import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { Link } from "react-router-dom";
import { useParams } from "react-router-dom";
import { Copy, Check, Pin, PinOff } from "lucide-react";
import { useInfiniteQuery } from "@tanstack/react-query";

import { indexerClient } from "@/lib/api/indexer";
import { addressToScriptHex, isHex } from "@/lib/decode";
import { PAGINATION } from "@/lib/constants";
import { sumVtxoValue, hasMorePages } from "@/lib/vtxo-aggregation";
import { inStatusBucket } from "@/lib/vtxo-display";
import { debounce } from "@/lib/debounce";
import { copyToClipboard, cn } from "@/lib/utils";
import { useRecentSearches } from "@/hooks/use-recent-searches";
import { usePendingOutpoints } from "@/hooks/use-pending-outpoints";
import { MoneyDisplay } from "@/components/shared/money-display";
import { VtxoList } from "@/components/shared/vtxo-list";
import { AddressStats } from "@/components/shared/address-stats";
import { LoadingSpinner } from "@/components/shared/loading-spinner";
import { ErrorMessage } from "@/components/shared/error-message";
import { PageTransition } from "@/components/shared/page-transition";

type VtxoFilter = "all" | "spendable" | "recoverable" | "spent";
type StatusFilter = "all" | "preconfirmed" | "settled";

function CopyableValue({ value }: { value: string }) {
    const [copied, setCopied] = useState(false);

    const handleCopy = useCallback(() => {
        copyToClipboard(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    }, [value]);

    return (
        <div className="flex items-start gap-3 min-w-0">
            <span
                className="min-w-0 flex-1 break-all font-mono text-xs leading-6 text-foreground sm:text-sm"
                title={value}
            >
                {value}
            </span>
            <button
                onClick={handleCopy}
                className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors duration-150"
                title="Copy to clipboard"
                aria-label={copied ? "Copied to clipboard" : "Copy to clipboard"}
            >
                {copied ? (
                    <Check className="h-3.5 w-3.5 text-primary" />
                ) : (
                    <Copy className="h-3.5 w-3.5" />
                )}
            </button>
        </div>
    );
}

const FILTER_BUTTONS: { value: VtxoFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "spendable", label: "Spendable" },
    { value: "recoverable", label: "Recoverable" },
    { value: "spent", label: "Spent" },
];

const STATUS_BUTTONS: { value: StatusFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "preconfirmed", label: "Preconfirmed" },
    { value: "settled", label: "Settled" },
];

export function AddressPage() {
    const { address } = useParams<{ address: string }>();
    const [vtxoFilter, setVtxoFilter] = useState<VtxoFilter>("all");
    const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
    const { addRecentSearch, isPinned, pinSearch, unpinSearch } = useRecentSearches();
    const subscriptionRef = useRef<AbortController | null>(null);

    const scriptHex = useMemo(() => {
        if (!address) return null;
        try {
            return addressToScriptHex(address);
        } catch {
            return null;
        }
    }, [address]);

    useEffect(() => {
        if (address) addRecentSearch(address, "address");
    }, [address, addRecentSearch]);

    const { data, isLoading, error, fetchNextPage, hasNextPage, isFetchingNextPage, refetch } =
        useInfiniteQuery({
            queryKey: ["address-vtxos", scriptHex, vtxoFilter],
            queryFn: async ({ pageParam = 0 }) => {
                if (!scriptHex) throw new Error("Invalid address");

                const opts: Parameters<typeof indexerClient.getVtxos>[0] = {
                    scripts: [scriptHex],
                    pageIndex: pageParam,
                    pageSize: PAGINATION.MAX_PAGE_SIZE,
                };

                if (vtxoFilter === "spendable") opts.spendableOnly = true;
                if (vtxoFilter === "spent") opts.spentOnly = true;
                if (vtxoFilter === "recoverable") opts.recoverableOnly = true;

                return indexerClient.getVtxos(opts);
            },
            getNextPageParam: (lastPage) =>
                hasMorePages(lastPage.page) ? lastPage.page!.next : undefined,
            initialPageParam: 0,
            enabled: !!scriptHex,
        });

    useEffect(() => {
        if (!scriptHex) return;

        const abortController = new AbortController();
        subscriptionRef.current = abortController;

        const debouncedRefetch = debounce(() => {
            if (!abortController.signal.aborted) refetch();
        }, 1500);

        async function subscribe() {
            try {
                const subscriptionId = await indexerClient.subscribeForScripts([scriptHex!]);
                const subscription = indexerClient.getSubscription(
                    subscriptionId,
                    abortController.signal,
                );

                for await (const _event of subscription) {
                    if (abortController.signal.aborted) break;
                    debouncedRefetch();
                }
            } catch (err) {
                if (!abortController.signal.aborted) {
                    console.error("Subscription error:", err);
                }
            }
        }

        subscribe();

        return () => {
            debouncedRefetch.cancel();
            abortController.abort();
            subscriptionRef.current = null;
        };
    }, [scriptHex, refetch]);

    // Auto-drain every page so balances reflect the complete dataset.
    useEffect(() => {
        if (hasNextPage && !isFetchingNextPage) {
            fetchNextPage();
        }
    }, [hasNextPage, isFetchingNextPage, fetchNextPage, data?.pages.length]);

    const allVtxos = useMemo(() => data?.pages.flatMap((page) => page.vtxos) ?? [], [data]);

    // Detect spends that were submitted but not finalized. Only query when at least
    // one VTXO is actually spent, so addresses with nothing spent pay no extra request.
    const anySpent = useMemo(
        () => allVtxos.some((v) => v.isSpent || (!!v.spentBy && v.spentBy !== "")),
        [allVtxos],
    );

    const pendingOutpoints = usePendingOutpoints({
        scripts: scriptHex ? [scriptHex] : undefined,
        enabled: !!scriptHex && anySpent,
    });

    const filteredVtxos = useMemo(() => {
        if (statusFilter === "all") return allVtxos;
        return allVtxos.filter((vtxo) => inStatusBucket(vtxo, statusFilter));
    }, [allVtxos, statusFilter]);

    const filteredBalance = useMemo(() => sumVtxoValue(filteredVtxos), [filteredVtxos]);

    const isDraining = hasNextPage || isFetchingNextPage;

    const isScript = !!address && isHex(address) && address.length % 2 === 0;
    const pageLabel = isScript ? "Script" : "Address";

    const pinned = address ? isPinned(address) : false;

    const handleTogglePin = useCallback(() => {
        if (!address) return;
        if (pinned) {
            unpinSearch(address);
        } else {
            pinSearch(address, "address");
        }
    }, [pinned, address, pinSearch, unpinSearch]);

    if (!scriptHex) {
        return (
            <div className="space-y-6">
                <Breadcrumb label={pageLabel} />
                <ErrorMessage message="Could not decode this address or script. Check the value and try again." />
            </div>
        );
    }

    return (
        <PageTransition>
            <div className="space-y-6">
                <Breadcrumb label={pageLabel} />

                <section className="rounded-xl border border-border bg-card p-5 sm:p-6">
                    <div className="mb-4 flex items-center justify-between gap-4">
                        <h1 className="font-heading text-2xl font-semibold text-foreground">
                            {pageLabel}
                        </h1>
                        <button
                            onClick={handleTogglePin}
                            className={cn(
                                "inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition-colors duration-150",
                                pinned
                                    ? "bg-accent text-accent-foreground border-primary/20 hover:bg-accent/80"
                                    : "text-muted-foreground border-border hover:bg-secondary hover:text-foreground",
                            )}
                            title={
                                pinned
                                    ? `Unpin ${pageLabel.toLowerCase()}`
                                    : `Pin ${pageLabel.toLowerCase()}`
                            }
                            aria-label={
                                pinned
                                    ? `Unpin this ${pageLabel.toLowerCase()}`
                                    : `Pin this ${pageLabel.toLowerCase()}`
                            }
                            aria-pressed={pinned}
                        >
                            {pinned ? (
                                <PinOff className="h-3.5 w-3.5" />
                            ) : (
                                <Pin className="h-3.5 w-3.5" />
                            )}
                            {pinned ? "Pinned" : "Pin"}
                        </button>
                    </div>
                    <CopyableValue value={address!} />
                    {!isScript && (
                        <details className="mt-4 border-t border-border pt-3">
                            <summary className="w-fit cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                                Script hex
                            </summary>
                            <div className="mt-2">
                                <CopyableValue value={scriptHex} />
                            </div>
                        </details>
                    )}
                </section>

                {!isLoading && !error && allVtxos.length > 0 && (
                    <AddressStats vtxos={allVtxos} isDraining={isDraining} />
                )}

                <div className="space-y-4">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
                        <h2 className="font-heading text-xl font-semibold text-foreground">
                            Virtual outputs
                        </h2>
                        <span className="text-sm text-muted-foreground">
                            {filteredVtxos.length.toLocaleString()} output
                            {filteredVtxos.length !== 1 ? "s" : ""}
                        </span>
                    </div>
                    <div className="space-y-3">
                        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                            <span className="w-10 text-xs font-medium text-muted-foreground mr-1">
                                Type
                            </span>
                            {FILTER_BUTTONS.map((btn) => (
                                <button
                                    key={btn.value}
                                    onClick={() => setVtxoFilter(btn.value)}
                                    aria-pressed={vtxoFilter === btn.value}
                                    className={cn(
                                        "text-xs px-3 py-2 rounded-lg border transition-colors duration-150",
                                        vtxoFilter === btn.value
                                            ? "bg-accent text-accent-foreground border-primary/20"
                                            : "text-muted-foreground border border-border hover:text-foreground",
                                    )}
                                >
                                    {btn.label}
                                </button>
                            ))}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                            <span className="w-10 text-xs font-medium text-muted-foreground mr-1">
                                Status
                            </span>
                            {STATUS_BUTTONS.map((btn) => (
                                <button
                                    key={btn.value}
                                    onClick={() => setStatusFilter(btn.value)}
                                    aria-pressed={statusFilter === btn.value}
                                    className={cn(
                                        "text-xs px-3 py-2 rounded-lg border transition-colors duration-150",
                                        statusFilter === btn.value
                                            ? "bg-accent text-accent-foreground border-primary/20"
                                            : "text-muted-foreground border border-border hover:text-foreground",
                                    )}
                                >
                                    {btn.label}
                                </button>
                            ))}
                        </div>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
                    <span className="text-muted-foreground">Selected output value</span>
                    <MoneyDisplay
                        sats={filteredBalance}
                        className="text-foreground font-mono text-sm"
                    />
                    {isDraining && (
                        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                            <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
                            Loading all VTXOs…
                        </span>
                    )}
                </div>

                {isLoading ? (
                    <LoadingSpinner />
                ) : error ? (
                    <ErrorMessage
                        message={error instanceof Error ? error.message : "Failed to fetch VTXOs"}
                    />
                ) : (
                    <>
                        <VtxoList
                            vtxos={filteredVtxos}
                            variant="dense-rows"
                            pendingOutpoints={pendingOutpoints}
                        />
                        {isFetchingNextPage && <LoadingSpinner />}
                        {!isDraining && filteredVtxos.length > 0 && (
                            <p className="text-center text-xs text-muted-foreground py-4">
                                All VTXOs loaded
                            </p>
                        )}
                    </>
                )}
            </div>
        </PageTransition>
    );
}

function Breadcrumb({ label }: { label: string }) {
    return (
        <div className="flex items-center gap-3">
            <Link
                to="/"
                className="text-sm text-muted-foreground hover:text-foreground transition-colors duration-200"
            >
                Home
            </Link>
            <span className="text-muted-foreground">/</span>
            <span className="text-sm text-foreground">{label}</span>
        </div>
    );
}
