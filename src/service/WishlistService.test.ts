import { beforeEach, describe, expect, it, vi } from "vitest";
import { CREDENTIALS_ENDPOINT } from "./ProviderAuthService";

/** Derived from the real constant, so the fake follows wherever it points. */
const CREDENTIALS_HOST = new URL(CREDENTIALS_ENDPOINT).hostname;

/*
 * End-to-end tests for the wishlist alert flow, with Steam and ITAD faked.
 *
 * Every external dependency comes through @decky/api (`fetchNoCors`, `call`,
 * `toaster`), which vitest swaps for src/test/decky-api.stub.ts, so the real
 * code path runs end to end and the tests assert on the toasts it produces.
 *
 * Each test gets fresh module instances (the services are singletons holding
 * their own caches), so scenarios cannot leak into one another.
 */

const STEAM_ID = "76561197960287930";
const API_KEY = "k".repeat(32);

interface FakeDeal {
    shopId: number;
    shopName: string;
    amount: number;
    cut: number;
}

interface WorldState {
    /** When true, ITAD's price endpoint fails, as it would in an outage. */
    pricesFail?: boolean;
    /**
     * Steam app ids on the wishlist. null means the public API shows nothing -
     * which Steam returns identically for an empty wishlist and a private one.
     */
    wishlist: number[] | null;
    /**
     * What the in-client dynamicstore route returns, or undefined when that
     * route is unavailable and the service must fall back to the public API.
     */
    clientWishlist?: number[];
    /** Answer to the one-time data notice; defaults to keeping alerts on. */
    consent?: boolean;
    /** Steam app id -> ITAD game id. Missing entries mean ITAD does not know it. */
    itadIds: Record<string, string>;
    /** ITAD game id -> the offers live right now. */
    deals: Record<string, FakeDeal[]>;
    /** ITAD game id -> display title. */
    titles: Record<string, string>;
}

function makeWorld(overrides: Partial<WorldState> = {}): WorldState {
    return {
        wishlist: [1086940],
        itadIds: { "1086940": "game-bg3" },
        deals: {},
        titles: { "game-bg3": "Baldur's Gate 3" },
        ...overrides,
    };
}

/** Fake @decky/api handlers for this world. */
function makeDecky(world: WorldState) {
    const toasts: { title: string; body: string; onClick?: () => void }[] = [];
    const settingsStore: Record<string, unknown> = {};
    const requests: { url: string; body?: string }[] = [];

    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    const httpError = (status: number) => new Response("", { status });

    const handlers = {
        call: async (method: string, key: string, value: unknown) => {
            if (method === "settings_load") return key in settingsStore ? settingsStore[key] : value;
            if (method === "settings_save") { settingsStore[key] = value; return value; }
            throw new Error(`unexpected backend call: ${method}`);
        },

        fetchNoCors: async (url: string, init?: any): Promise<Response> => {
            requests.push({ url, body: init?.body });
            const target = new URL(url);

            // Provider credentials.
            if (target.hostname === CREDENTIALS_HOST) {
                return json({ itad_api_key: API_KEY });
            }

            // Steam's wishlist API.
            if (target.hostname === "api.steampowered.com") {
                // Steam answers 200 {"response":{}} for an empty wishlist AND
                // for a private one - the two are indistinguishable here.
                if (world.wishlist === null || world.wishlist.length === 0) return json({ response: {} });
                return json({ response: { items: world.wishlist.map(appid => ({ appid })) } });
            }

            // ITAD bulk Steam-app-id -> game-id lookup.
            if (target.pathname === "/lookup/id/shop/61/v1") {
                const requested: string[] = JSON.parse(init.body);
                const out: Record<string, string> = {};
                for (const key of requested) {
                    const appId = key.replace("app/", "");
                    if (world.itadIds[appId]) out[key] = world.itadIds[appId];
                }
                return json(out);
            }

            // ITAD live prices.
            if (target.pathname === "/games/prices/v3") {
                if (world.pricesFail) return httpError(503);
                const requested: string[] = JSON.parse(init.body);
                return json(requested.map(id => ({
                    id,
                    deals: (world.deals[id] || []).map(d => ({
                        shop: { id: d.shopId, name: d.shopName },
                        price: { amount: d.amount, currency: "EUR" },
                        regular: { amount: 59.99, currency: "EUR" },
                        cut: d.cut,
                        url: "https://example.com/deal",
                    })),
                })));
            }

            // ITAD game info (titles for notifications).
            if (target.pathname === "/games/info/v2") {
                const id = target.searchParams.get("id") || "";
                return json({ title: world.titles[id] ?? "Unknown Game" });
            }

            return httpError(404);
        },
    };

    return { handlers, toasts, settingsStore, requests, noticesShown: 0 };
}

/** Fresh module instances plus a wired-up fake device. */
async function boot(world: WorldState) {
    vi.resetModules();

    (globalThis as any).window = { App: { m_CurrentUser: { strSteamID: STEAM_ID } } };

    const harness = makeDecky(world);
    const deckyApi = (await import("@decky/api") as any).deckyApi;
    deckyApi.call = harness.handlers.call;
    deckyApi.fetchNoCors = harness.handlers.fetchNoCors;
    deckyApi.toasts = harness.toasts;

    const { Cache } = await import("../utils/Cache");
    // SETTINGS is a `let` binding assigned by init(), so hold the module and
    // read through it rather than destructuring the (still undefined) value.
    const settingsModule = await import("../utils/Settings");
    const { Settings, Setting } = settingsModule;
    const { wishlistService } = await import("./WishlistService");
    const decky = await import("@decky/ui") as any;
    decky.resetNavCalls();

    Cache.init();
    Settings.init();
    wishlistService.askConsent = async () => { harness.noticesShown++; return world.consent ?? true; };

    // The in-client route goes through the page's own fetch, not Decky's
    // fetchNoCors, because only the page carries the Steam store session. Leaving
    // pageFetch undefined is how a world says that route is unavailable, which
    // is what forces the fall back to the public API.
    wishlistService.pageFetch = world.clientWishlist === undefined
        // Route unavailable. Explicitly stubbed rather than left undefined:
        // undefined would fall through to the real global fetch and put these
        // tests on the network.
        ? (async () => { throw new Error("dynamicstore unavailable in this world"); }) as any
        : (async (_url: any, init: any) => {
            // The session is what makes this route work at all; a request
            // without it would be answered as an anonymous one.
            expect(init?.credentials).toBe("include");
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ rgWishlist: world.clientWishlist }),
            };
        }) as any;

    return { ...harness, wishlistService, settingsModule, Setting, navCalls: decky.navCalls };
}

const deal = (overrides: Partial<FakeDeal> = {}): FakeDeal => ({
    shopId: 61,
    shopName: "Steam",
    amount: 29.99,
    cut: 50,
    ...overrides,
});

describe("wishlist alerts, end to end", () => {
    beforeEach(() => {
        vi.resetModules();
    });

    it("says nothing on the first run, even though a sale is already live", async () => {
        const world = makeWorld({ deals: { "game-bg3": [deal()] } });
        const { wishlistService, toasts } = await boot(world);

        const result = await wishlistService.check();

        expect(toasts).toEqual([]);
        expect(result.seeded).toBe(true);
    });

    it("notifies when a new sale appears after the baseline is set", async () => {
        // Pass 1: nothing on sale, so the baseline is empty.
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();
        expect(toasts).toEqual([]);

        // Pass 2: the sale starts. This is the moment the user cares about.
        world.deals["game-bg3"] = [deal({ amount: 29.99, cut: 50 })];
        const result = await wishlistService.check();

        expect(result.found).toBe(1);
        expect(toasts).toHaveLength(1);
        expect(toasts[0].title).toBe("Baldur's Gate 3");
        expect(toasts[0].body).toContain("50");
        expect(toasts[0].body).toContain("29.99 EUR");
        expect(toasts[0].body).toContain("Steam");
    });

    it("does not repeat itself while the same sale continues", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal()];
        await wishlistService.check();
        expect(toasts).toHaveLength(1);

        await wishlistService.check();
        await wishlistService.check();
        expect(toasts).toHaveLength(1);
    });

    it("notifies again when the discount deepens", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ amount: 29.99, cut: 50 })];
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ amount: 17.99, cut: 70 })];
        await wishlistService.check();

        expect(toasts).toHaveLength(2);
        expect(toasts[1].body).toContain("17.99 EUR");
    });

    it("notifies again when a sale ends and later returns", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal()];
        await wishlistService.check();
        expect(toasts).toHaveLength(1);

        world.deals["game-bg3"] = []; // sale ends
        await wishlistService.check();

        world.deals["game-bg3"] = [deal()]; // and comes back
        await wishlistService.check();

        expect(toasts).toHaveLength(2);
    });

    it("reports a non-Steam sale, which Steam itself would never tell you about", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ shopId: 35, shopName: "gog.com", amount: 24.99, cut: 58 })];
        await wishlistService.check();

        expect(toasts[0].body).toContain("GOG");
    });

    it("stays quiet for a discount below the configured threshold", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ cut: 10 })];
        const result = await wishlistService.check();

        expect(result.found).toBe(0);
        expect(toasts).toEqual([]);
    });

    it("collapses a large batch into a single summary rather than flooding", async () => {
        const world = makeWorld({
            wishlist: [1, 2, 3, 4, 5],
            itadIds: { "1": "g1", "2": "g2", "3": "g3", "4": "g4", "5": "g5" },
            titles: { g1: "Game One", g2: "Game Two", g3: "Game Three", g4: "Game Four", g5: "Game Five" },
            deals: {},
        });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        for (const id of ["g1", "g2", "g3", "g4", "g5"]) {
            world.deals[id] = [deal({ cut: 60 })];
        }
        await wishlistService.check();

        expect(toasts).toHaveLength(1);
        expect(toasts[0].title).toContain("5");
    });

    it("re-announces current sales after the alert history is reset", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal()];
        await wishlistService.check();
        expect(toasts).toHaveLength(1);

        // Resetting must not re-seed, or it would silently swallow everything.
        await wishlistService.resetAlertHistory();
        await wishlistService.check();

        expect(toasts).toHaveLength(2);
    });

    it("reads the wishlist from the Steam client session when it is available", async () => {
        // The public API returns nothing - a private wishlist, as far as it is
        // concerned. The in-client route still sees the games, which is the
        // whole reason it is preferred.
        const world = makeWorld({
            wishlist: null,
            clientWishlist: [1086940],
            deals: { "game-bg3": [deal()] },
        });
        const { wishlistService, requests } = await boot(world);

        const result = await wishlistService.check();

        expect(result.error).toBeUndefined();
        expect(result.checked).toBe(1);
        // The public API, which shows nothing for this account, is not consulted.
        expect(requests.some(r => r.url.includes("IWishlistService"))).toBe(false);
    });

    it("falls back to the public API when the client route is unavailable", async () => {
        const world = makeWorld({ wishlist: [1086940], deals: { "game-bg3": [deal()] } });
        const { wishlistService, requests } = await boot(world);

        const result = await wishlistService.check();

        expect(result.checked).toBe(1);
        expect(requests.some(r => r.url.includes("IWishlistService"))).toBe(true);
    });

    it("does not report an empty wishlist when the client route returns none", async () => {
        // Steam cannot tell us whether this is empty or private, so the one
        // message has to cover both. What it must not do is look like success.
        const world = makeWorld({ wishlist: null, clientWishlist: [] });
        const { wishlistService } = await boot(world);

        const result = await wishlistService.check();

        expect(result.error).toBe("emptyWishlist");
    });

    it("records the time of a check that found nothing", async () => {
        // Returning early left the panel saying "Not checked yet" immediately
        // after a check that had in fact just run.
        const world = makeWorld({ wishlist: [] });
        const { wishlistService, settingsStore } = await boot(world);

        await wishlistService.check();

        expect(Number(settingsStore["wishlistLastCheck"])).toBeGreaterThan(0);
    });

    it("reports a missing SteamID rather than calling Steam with a bad id", async () => {
        const world = makeWorld();
        const { wishlistService, requests } = await boot(world);
        (globalThis as any).window = { App: { m_CurrentUser: { strSteamID: "not-a-steamid" } } };

        const result = await wishlistService.check();

        expect(result.error).toBe("noSteamId");
        expect(requests.some(r => r.url.includes("api.steampowered.com"))).toBe(false);
    });

    it("does nothing at all when alerts are switched off", async () => {
        const world = makeWorld({ deals: { "game-bg3": [deal()] } });
        const { wishlistService, settingsModule, Setting, toasts, requests } = await boot(world);

        await settingsModule.SETTINGS.save(Setting.WISHLIST_ALERTS, false);
        const result = await wishlistService.check();

        expect(result.error).toBe("disabled");
        expect(toasts).toEqual([]);
        expect(requests.some(r => r.url.includes("api.steampowered.com"))).toBe(false);
    });

    it("skips wishlist entries ITAD does not recognise without failing the run", async () => {
        const world = makeWorld({
            wishlist: [1086940, 999999],
            itadIds: { "1086940": "game-bg3" },
            deals: { "game-bg3": [] },
        });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal()];
        const result = await wishlistService.check();

        expect(result.checked).toBe(1);
        expect(toasts).toHaveLength(1);
    });

    it("sends the SteamID only to Steam, and never to ITAD or the credentials endpoint", async () => {
        const world = makeWorld({ deals: { "game-bg3": [deal()] } });
        const { wishlistService, requests } = await boot(world);

        await wishlistService.check();

        const leaked = requests.filter(r =>
            !r.url.includes("api.steampowered.com") &&
            (r.url.includes(STEAM_ID) || (r.body ?? "").includes(STEAM_ID))
        );
        expect(leaked).toEqual([]);
    });
});

describe("notification click-through", () => {
    it("takes you to the game's Steam store page, where the comparison is shown", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts, navCalls } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ shopId: 35, shopName: "gog.com", cut: 60 })];
        await wishlistService.check();

        expect(toasts[0].onClick).toBeTypeOf("function");

        toasts[0].onClick!();

        expect(navCalls).toContainEqual({
            method: "NavigateToSteamWeb",
            arg: "https://store.steampowered.com/app/1086940/",
        });
    });

    it("closes the quick access menu first, so the page is actually visible", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts, navCalls } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal()];
        await wishlistService.check();
        toasts[0].onClick!();

        expect(navCalls[0].method).toBe("CloseSideMenus");
    });

    it("makes the summary toast open the deals list, which shows every game found", async () => {
        const world = makeWorld({
            wishlist: [11, 22, 33, 44],
            itadIds: { "11": "g1", "22": "g2", "33": "g3", "44": "g4" },
            titles: { g1: "One", g2: "Two", g3: "Three", g4: "Four" },
            deals: {},
        });
        const { wishlistService, toasts, navCalls } = await boot(world);
        await wishlistService.check();

        // g3 has the deepest discount, so it headlines the summary.
        world.deals["g1"] = [deal({ cut: 30 })];
        world.deals["g2"] = [deal({ cut: 40 })];
        world.deals["g3"] = [deal({ cut: 80 })];
        world.deals["g4"] = [deal({ cut: 50 })];
        await wishlistService.check();

        expect(toasts).toHaveLength(1);
        expect(toasts[0].body).toContain("Three");

        toasts[0].onClick!();

        expect(navCalls).toContainEqual({ method: "Navigate", arg: "/deckysales/deals" });
    });

    it("keeps deals in the list on later checks, after they stop being announced", async () => {
        // Opening the list hours later must still show what is on sale, even
        // though those deals were announced once and are now quiet.
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, settingsModule, Setting, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ cut: 50 })];
        await wishlistService.check();
        expect(toasts).toHaveLength(1);

        // Second pass over the same sale: nothing new to announce...
        await wishlistService.check();
        expect(toasts).toHaveLength(1);

        // ...but the list must not go empty.
        const stored = await settingsModule.SETTINGS.load(Setting.WISHLIST_DEALS);
        expect(Object.keys(stored)).toEqual(["1086940"]);
    });

    it("records every qualifying deal for the list, not just the ones announced", async () => {
        const world = makeWorld({
            wishlist: [11, 22, 33, 44],
            itadIds: { "11": "g1", "22": "g2", "33": "g3", "44": "g4" },
            titles: { g1: "One", g2: "Two", g3: "Three", g4: "Four" },
            deals: {},
        });
        const { wishlistService, settingsModule, Setting } = await boot(world);
        await wishlistService.check();

        world.deals["g1"] = [deal({ cut: 30, amount: 10 })];
        world.deals["g2"] = [deal({ cut: 40, amount: 20 })];
        world.deals["g3"] = [deal({ cut: 80, amount: 5, shopId: 35, shopName: "gog.com" })];
        world.deals["g4"] = [deal({ cut: 50, amount: 30 })];
        await wishlistService.check();

        const stored = await settingsModule.SETTINGS.load(Setting.WISHLIST_DEALS);

        expect(Object.keys(stored).sort()).toEqual(["11", "22", "33", "44"]);
        expect(stored["33"]).toMatchObject({ gameId: "g3", cut: 80, amount: 5, store: "GOG" });
    });
});

describe("resilience to a price-provider outage", () => {
    it("does not wipe the alert history when ITAD prices fail", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, settingsModule, Setting, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ cut: 50 })];
        await wishlistService.check();
        expect(toasts).toHaveLength(1);

        const before = await settingsModule.SETTINGS.load(Setting.WISHLIST_SEEN);

        // ITAD goes down. Nothing should be forgotten.
        world.pricesFail = true;
        const result = await wishlistService.check();
        expect(result.error).toBe("noPrices");

        expect(await settingsModule.SETTINGS.load(Setting.WISHLIST_SEEN)).toEqual(before);
    });

    it("does not blank the deals list when ITAD prices fail", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, settingsModule, Setting } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ cut: 50 })];
        await wishlistService.check();

        world.pricesFail = true;
        await wishlistService.check();

        const stored = await settingsModule.SETTINGS.load(Setting.WISHLIST_DEALS);
        expect(Object.keys(stored)).toEqual(["1086940"]);
    });

    it("does not re-announce everything once ITAD recovers", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService, toasts } = await boot(world);
        await wishlistService.check();

        world.deals["game-bg3"] = [deal({ cut: 50 })];
        await wishlistService.check();
        expect(toasts).toHaveLength(1);

        world.pricesFail = true;
        await wishlistService.check();

        world.pricesFail = false;
        await wishlistService.check();

        expect(toasts).toHaveLength(1);
    });
});

describe("wishlists larger than the check limit", () => {
    it("tells the caller how much of the wishlist was actually checked", async () => {
        const world = makeWorld({
            wishlist: Array.from({ length: 501 }, (_, i) => i + 1),
            itadIds: {},
        });
        const { wishlistService } = await boot(world);

        const result = await wishlistService.check();

        expect(result.limited).toEqual({ checked: 500, total: 501 });
    });

    it("reports no limit for a wishlist within it", async () => {
        const world = makeWorld({ deals: { "game-bg3": [] } });
        const { wishlistService } = await boot(world);

        const result = await wishlistService.check();

        expect(result.limited).toBeUndefined();
    });
});

describe("data notice and cancellation", () => {
    const itadRequests = (requests: { url: string }[]) => requests.filter(r => r.url.includes("isthereanydeal.com"));

    it("shows the notice once, before anything goes to IsThereAnyDeal", async () => {
        const world = makeWorld({ deals: { "game-bg3": [deal()] } });
        const harness = await boot(world);
        let sentBeforeNotice = -1;
        harness.wishlistService.askConsent = async () => { harness.noticesShown++; sentBeforeNotice = itadRequests(harness.requests).length; return true; };

        await harness.wishlistService.check();
        await harness.wishlistService.check();

        expect(harness.noticesShown).toBe(1);
        expect(sentBeforeNotice).toBe(0);
        expect(itadRequests(harness.requests).length).toBeGreaterThan(0);
    });

    it("turns alerts off and sends nothing when the user declines", async () => {
        const world = makeWorld({ consent: false, deals: { "game-bg3": [deal()] } });
        const { wishlistService, requests, settingsStore } = await boot(world);

        const result = await wishlistService.check();

        expect(result.error).toBe("declined");
        expect(settingsStore["wishlistAlerts"]).toBe(false);
        expect(itadRequests(requests)).toEqual([]);
    });

    it("sends nothing if no notice can be shown", async () => {
        const world = makeWorld({ deals: { "game-bg3": [deal()] } });
        const { wishlistService, requests } = await boot(world);
        wishlistService.askConsent = undefined;

        await wishlistService.check();

        expect(itadRequests(requests)).toEqual([]);
    });

    it("stops a running check when alerts are turned off", async () => {
        const world = makeWorld({ deals: { "game-bg3": [deal()] } });
        const harness = await boot(world);
        const original = harness.handlers.fetchNoCors;
        // Turn alerts off the moment the first ITAD request goes out.
        (await import("@decky/api") as any).deckyApi.fetchNoCors = async (url: string, init?: any) => {
            if (url.includes("isthereanydeal.com/lookup")) await harness.wishlistService.stop();
            return original(url, init);
        };

        const result = await harness.wishlistService.check();

        expect(result.error).toBe("cancelled");
        expect(harness.requests.some(r => r.url.includes("/games/prices/"))).toBe(false);
        expect(harness.toasts).toEqual([]);
    });
});
