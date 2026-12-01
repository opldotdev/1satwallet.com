import { DualSidebarLayout } from "@/components/dual-sidebar-layout";
import { FloorProvider } from "@/components/landing/floor-provider";
import { CWIRelayProvider } from "./cwi-relay-provider";

export default function MainLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<>
			<CWIRelayProvider />
			<FloorProvider>
				<DualSidebarLayout>{children}</DualSidebarLayout>
			</FloorProvider>
		</>
	);
}
