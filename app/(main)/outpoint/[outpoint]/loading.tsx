import { Skeleton } from "@/components/ui/skeleton";

/** The item page's own layout, so nothing moves when it arrives. */
export default function OutpointLoading() {
	return (
		<div className="mx-auto grid w-full max-w-5xl gap-6 p-4 md:grid-cols-[minmax(0,1fr)_20rem] md:items-start md:py-8">
			<p role="status" className="sr-only">
				Loading item…
			</p>
			<Skeleton className="aspect-square w-full rounded-xl" />
			<div className="flex flex-col gap-4">
				<div className="flex flex-col gap-2">
					<Skeleton className="h-8 w-3/4" />
					<Skeleton className="h-5 w-1/3" />
				</div>
				<Skeleton className="h-5 w-24" />
			</div>
		</div>
	);
}
