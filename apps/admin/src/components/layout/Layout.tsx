import { Menu, PanelLeft, PanelLeftClose } from "lucide-react";
import React, { useState } from "react";

import {
  AdminAccountIssueCard,
  AdminSignInCard,
} from "../auth/AdminAccessCards";
import { useBbpcAdminAuth } from "../auth/BbpcAdminAuthContext";
import { Button } from "../ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "../ui/sheet";
import { Sidebar } from "./Sidebar";

interface LayoutProps {
  children: React.ReactNode;
}

const Layout = ({ children }: LayoutProps) => {
  const { accountStatus, status, user } = useBbpcAdminAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  if (status === "loading" || accountStatus === "resolving") {
    return null;
  }

  // Sign-out and session expiry leave the browser on the current route, so
  // the way back in has to render here rather than on the dashboard alone.
  if (user === null || accountStatus !== "ready") {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-background">
        {user === null ? <AdminSignInCard /> : <AdminAccountIssueCard />}
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-background">
      {/* Desktop Sidebar */}
      {sidebarOpen && (
        <div className="fixed inset-y-0 z-50 hidden w-64 flex-col md:flex">
          <Sidebar />
        </div>
      )}

      {/* Desktop Toggle Button */}
      <div
        className="fixed top-4 z-[60] hidden md:block"
        style={{ left: sidebarOpen ? "272px" : "16px" }}
      >
        <Button
          variant="outline"
          size="icon"
          onClick={() => setSidebarOpen(!sidebarOpen)}
          className="border-2 border-border bg-card shadow-md hover:bg-accent"
        >
          {sidebarOpen ? (
            <PanelLeftClose className="h-4 w-4" />
          ) : (
            <PanelLeft className="h-4 w-4" />
          )}
        </Button>
      </div>

      {/* Mobile Header */}
      <div className="fixed left-0 right-0 top-0 z-50 flex h-16 items-center border-b bg-background px-4 md:hidden">
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Open navigation">
              <Menu className="h-6 w-6" />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-72 p-0">
            <SheetTitle className="sr-only">Admin navigation</SheetTitle>
            <Sidebar className="border-none" onNavigate={() => setMenuOpen(false)} />
          </SheetContent>
        </Sheet>
        <span className="ml-4 font-bold">BBPC Admin</span>
      </div>

      <main
        className={`min-w-0 flex-1 pt-16 md:pt-0 ${sidebarOpen ? "md:pl-64" : ""}`}
      >
        <div className="h-full space-y-6 p-4 break-words md:p-8">{children}</div>
      </main>
    </div>
  );
};

export default Layout;
