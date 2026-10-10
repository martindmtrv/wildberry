'use client'

import Link from "next/link"
import Image from "next/image"
import { usePathname } from "next/navigation"
import {
  LayoutDashboard,
  Settings,
  Package,
  AppWindow,
  Key,
  Users,
  FileText,
  Gift,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeft
} from "lucide-react"
import { useEffect, useState } from "react"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { ThemeToggle } from "@/components/theme-toggle"

interface SidebarProps extends React.HTMLAttributes<HTMLDivElement> {}

export function Sidebar({ className }: SidebarProps) {
  const pathname = usePathname()
  // Collapsing to icons is a desktop control; phones always get the full drawer
  const [isCollapsedOnDesktop, setIsCollapsed] = useState(false)
  const [isMobileOpen, setIsMobileOpen] = useState(false)
  const isCollapsed = isCollapsedOnDesktop && !isMobileOpen

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
      window.location.href = "/login"
    } catch (error) {
      console.error('Logout error:', error);
    }
  }

  // Close the drawer after navigating
  useEffect(() => {
    setIsMobileOpen(false)
  }, [pathname])

  return (
    <>
    {/* Phones: a top bar with a menu button; the sidebar slides in over the page */}
    <div className="fixed inset-x-0 top-0 z-30 flex h-14 items-center gap-2 border-b bg-background px-4 md:hidden">
      <Button
        variant="ghost"
        size="sm"
        className="h-9 w-9"
        aria-label="Open menu"
        onClick={() => setIsMobileOpen(true)}
      >
        <Menu className="h-5 w-5" />
      </Button>
      <span className="font-semibold">Wildberry</span>
    </div>
    {isMobileOpen && (
      <div
        className="fixed inset-0 z-40 bg-black/50 md:hidden"
        onClick={() => setIsMobileOpen(false)}
      />
    )}
    <div className={cn(
      "fixed inset-y-0 left-0 z-50 flex w-[280px] flex-col border-r bg-background",
      isMobileOpen ? "translate-x-0" : "-translate-x-full",
      "md:relative md:z-auto md:min-h-screen md:translate-x-0",
      isCollapsed ? "md:w-[80px]" : "md:w-[280px]",
      "transition-all duration-300 ease-in-out",
      className
    )}>
      <div className={cn(
        "flex items-center h-16 px-4 border-b",
        isCollapsed ? "justify-center" : "justify-between"
      )}>
        
        <div className={cn(
          "flex items-center gap-1",
          isCollapsed && "absolute right-2 top-20 flex-col gap-2"
        )}>
          <ThemeToggle />
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              "hidden h-8 w-8 md:inline-flex",
              isCollapsed && "mt-2"
            )}
            onClick={() => setIsCollapsed(!isCollapsed)}
          >
            {isCollapsed ? (
              <PanelLeft className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-auto">
        <div className="space-y-2 py-4">
          <div className="px-3">
            <div className="space-y-1">
              <Button
                variant={pathname === "/dashboard" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard">
                  <LayoutDashboard className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "Overview"}
                </Link>
              </Button>
            </div>
          </div>

          <div className="px-3">
            <div className="space-y-1">
              <Button
                variant={pathname === "/dashboard/apps" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard/apps">
                  <AppWindow className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "Manage Apps"}
                </Link>
              </Button>
            </div>
          </div>

          <div className="px-3 pt-4">
            <div className={cn(
              "text-xs font-semibold text-muted-foreground/60 pb-2 pl-3",
              isCollapsed && "hidden"
            )}>
              Product Catalog
            </div>
            <div className="space-y-1">
              <Button
                variant={pathname === "/dashboard/entitlements" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard/entitlements">
                  <Key className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "Entitlements"}
                </Link>
              </Button>
              <Button
                variant={pathname === "/dashboard/products" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard/products">
                  <Package className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "Products"}
                </Link>
              </Button>
              <Button
                variant={pathname === "/dashboard/offerings" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard/offerings">
                  <Gift className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "Offerings"}
                </Link>
              </Button>
            </div>
          </div>

          <div className="px-3 pt-4">
            <div className={cn(
              "text-xs font-semibold text-muted-foreground/60 pb-2 pl-3",
              isCollapsed && "hidden"
            )}>
              Settings
            </div>
            <div className="space-y-1">
              <Button
                variant={pathname === "/dashboard/settings/general" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard/settings/general">
                  <Settings className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "Notifications"}
                </Link>
              </Button>
              <Button
                variant={pathname === "/dashboard/settings/api-keys" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard/settings/api-keys">
                  <Key className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "API Keys"}
                </Link>
              </Button>
              <Button
                variant={pathname === "/dashboard/settings/audit-logs" ? "secondary" : "ghost"}
                className={cn(
                  "w-full hover:bg-secondary/80",
                  isCollapsed ? "justify-center px-2" : "justify-start"
                )}
                asChild
              >
                <Link href="/dashboard/settings/audit-logs">
                  <FileText className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
                  {!isCollapsed && "Audit Logs"}
                </Link>
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="mt-auto p-3 border-t bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <Button
          variant="ghost"
          className={cn(
            "w-full hover:bg-secondary/80",
            isCollapsed ? "justify-center px-2" : "justify-start"
          )}
          onClick={handleLogout}
        >
          <LogOut className={cn("h-4 w-4", !isCollapsed && "mr-2")} />
          {!isCollapsed && "Logout"}
        </Button>
      </div>
    </div>
    </>
  )
}
