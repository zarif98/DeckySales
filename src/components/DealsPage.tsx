import { Field, Navigation, PanelSection, PanelSectionRow } from "@decky/ui";
import { useEffect, useState } from "react";
import { SETTINGS, Setting } from "../utils/Settings";
import { RowDeal, fillMissingTitles, formatRowPrice, sortRowDeals, storePageUrlFor } from "../utils/Deals";
import { priceService } from "../service/PriceService";
import { t } from "../l10n";

/*
 * Full-page list of the wishlist deals found by the last check.
 *
 * Registered as a route so a notification can open it directly. Reading from
 * the stored results rather than re-querying keeps opening it instant and
 * offline-safe; the numbers are exactly what the notification was about.
 */

/** Bound the title lookups, which cost one request each. */
const MAX_TITLE_LOOKUPS = 60;

const DealsPage = () => {
    const [deals, setDeals] = useState<Record<string, RowDeal>>({});
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let mounted = true;

        async function load() {
            const stored = await SETTINGS.load(Setting.WISHLIST_DEALS);
            const current: Record<string, RowDeal> =
                stored && typeof stored === "object" && !Array.isArray(stored) ? { ...stored } : {};

            if (!mounted) return;
            setDeals(current);
            setLoading(false);

            // Usually filled in by the check already; look up any stragglers.
            const changed = await fillMissingTitles(current, id => priceService.getGameTitle(id), {
                max: MAX_TITLE_LOOKUPS,
                onTitle: () => { if (mounted) setDeals({ ...current }); },
                shouldStop: () => !mounted,
            });

            if (changed && mounted) {
                await SETTINGS.save(Setting.WISHLIST_DEALS, current);
            }
        }

        load();
        return () => { mounted = false; };
    }, []);

    const rows = sortRowDeals(deals);

    const openStorePage = (appId: string) => {
        Navigation.CloseSideMenus();
        Navigation.NavigateToSteamWeb(storePageUrlFor(appId));
    };

    return (
        <div style={{ marginTop: "40px", height: "calc(100% - 40px)", overflowY: "auto" }}>
            <PanelSection title={t("deals.title")}>
                {loading && (
                    <PanelSectionRow>
                        <div style={{ color: "#8f98a0", fontSize: "13px" }}>{t("store.loading")}</div>
                    </PanelSectionRow>
                )}

                {!loading && rows.length === 0 && (
                    <PanelSectionRow>
                        <div style={{ color: "#8f98a0", fontSize: "13px", lineHeight: 1.5 }}>
                            {t("deals.empty")}
                        </div>
                    </PanelSectionRow>
                )}

                {rows.map(({ appId, deal }) => (
                    <Field
                        key={appId}
                        focusable
                        highlightOnFocus
                        onActivate={() => openStorePage(appId)}
                        onClick={() => openStorePage(appId)}
                        label={deal.title || appId}
                        description={formatRowPrice(deal, t("deals.priceLine"))}
                    >
                        <span style={{ fontWeight: "bold", color: "#beee11" }}>-{deal.cut}%</span>
                    </Field>
                ))}

                {!loading && rows.length > 0 && (
                    <PanelSectionRow>
                        <div style={{ fontSize: "11px", color: "#6b7280", marginTop: "6px" }}>
                            {t("deals.footerHint")}
                        </div>
                    </PanelSectionRow>
                )}
            </PanelSection>
        </div>
    );
};

export default DealsPage;
