import { queryOptions, useQuery } from "@tanstack/react-query";
import { fetchBsvRate } from "@/lib/price/bsv-rate";

const REFRESH_MS = 5 * 60 * 1000;

/** The site's one BSV/USD rate query, refreshed every 5 minutes. */
export const bsvRateQueryOptions = queryOptions({
	queryKey: ["bsv-rate"],
	queryFn: () => fetchBsvRate(),
	refetchInterval: REFRESH_MS,
	refetchIntervalInBackground: true,
});

export function useExchangeRate() {
	const query = useQuery(bsvRateQueryOptions);

	return {
		rate: query.data ? Number(query.data.usdPerBsv) : null,
		quote: query.data ?? null,
		loading: query.isFetching,
		error: query.isError ? "Failed to load exchange rate" : null,
	};
}
