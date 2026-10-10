import { Sidebar } from "@/components/layout/sidebar"

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <div className="flex min-h-screen">
      <Sidebar className="border-r md:bg-gray-100/40" />
      {/* On phones the sidebar is a drawer under a fixed top bar (h-14) */}
      <div className="min-w-0 flex-1 p-4 pt-[4.5rem] md:p-8">
        {children}
      </div>
    </div>
  )
}
