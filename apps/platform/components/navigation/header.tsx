"use client";

import Link from "next/link";
import Image from "next/image";
import { Button } from "@/components/ui/button";
import type { ReactElement } from "react";
import { Menu } from "lucide-react";
import { Show, UserButton, useUser } from "@clerk/nextjs";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  SheetClose,
} from "@/components/ui/sheet";

interface HeaderProps {
  hasClerk?: boolean;
}

const navLinks = [
  { href: "/instructors", label: "Instructors", external: false },
  { href: "https://home.huckleberry.art/store", label: "Courses", external: true },
];

type UserLike = { publicMetadata?: { role?: unknown } } | null | undefined;

/**
 * Resolves the dashboard route based on the user's role metadata.
 */
function getDashboardHref(user: UserLike): "/admin" | "/instructor/dashboard" | "/dashboard" {
  const roleVal = typeof user?.publicMetadata?.role === "string" ? user.publicMetadata.role.toLowerCase() : "student";
  if (roleVal === "admin") return "/admin";
  if (roleVal === "instructor") return "/instructor/dashboard";
  return "/dashboard";
}

/**
 * Determines whether the user role can access the "My Files" link.
 */
function canViewMyFiles(user: UserLike): boolean {
  const role = typeof user?.publicMetadata?.role === "string" ? user.publicMetadata.role.toLowerCase() : "";
  return role === "instructor" || role === "admin";
}

/**
 * Drive's canonical location is `/drive` on the platform origin (a Next.js
 * multi-zone). Until `DRIVE_ZONE_URL` is configured for an environment, fall
 * back to Drive's standalone domain so the link does not 404.
 */
const DRIVE_HREF =
  process.env.NEXT_PUBLIC_DRIVE_PATH_ENABLED === "true"
    ? "/drive"
    : "https://drive.huckleberry.art";

/**
 * Renders a link to the instructor/admin file drive when the user is authorized.
 * A plain `<a>` is used for the cross-zone `/drive` target: Next.js `<Link>`
 * would try to soft-navigate into a route owned by another deployment.
 */
function MyFilesButton(): ReactElement | null {
  const { user, isLoaded } = useUser();
  if (!isLoaded || !user) return null;
  if (!canViewMyFiles(user)) return null;
  return (
    <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-white hover:bg-white/10 uppercase tracking-wide text-xs">
      <a href={DRIVE_HREF}>My Files</a>
    </Button>
  );
}

/**
 * Renders the dashboard link for signed-in users.
 */
function DashboardButton(): ReactElement {
  const { user, isLoaded } = useUser();
  const href = getDashboardHref(user);
  return (
    <Button asChild disabled={!isLoaded} variant="ghost" size="sm" className="text-muted-foreground hover:text-white hover:bg-white/10 uppercase tracking-wide text-xs">
      <Link href={href}>Dashboard</Link>
    </Button>
  );
}

/**
 * Renders the dashboard link inside the mobile navigation sheet.
 */
function MobileDashboardButton(): ReactElement {
  const { user } = useUser();
  const href = getDashboardHref(user);
  return (
    <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-white w-full justify-start uppercase tracking-wide">
      <Link href={href}>Dashboard</Link>
    </Button>
  );
}

/**
 * Renders the "My Files" link inside the mobile navigation sheet for authorized users.
 */
function MobileMyFilesLink(): ReactElement | null {
  const { user, isLoaded } = useUser();
  if (!isLoaded || !user) return null;
  if (!canViewMyFiles(user)) return null;
  return (
    <SheetClose asChild>
      <a
        href={DRIVE_HREF}
        className="text-base font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:text-white"
      >
        My Files
      </a>
    </SheetClose>
  );
}

/**
 * Renders sign-in/sign-up buttons when Clerk is available but the user is signed out.
 */
function FallbackAuthButtons(): ReactElement {
  return (
    <>
      <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-white hover:bg-white/10 uppercase tracking-wide text-xs">
        <Link href="/sign-in">Sign In</Link>
      </Button>
      <Button asChild size="sm" className="bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide text-xs font-semibold">
        <Link href="/sign-up">Get Started</Link>
      </Button>
    </>
  );
}

/**
 * Renders sign-in/sign-up buttons inside the mobile sheet when Clerk is unavailable.
 */
function FallbackMobileAuthButtons(): ReactElement {
  return (
    <div className="flex flex-col gap-4">
      <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-white w-full justify-start uppercase tracking-wide">
        <Link href="/sign-in">Sign In</Link>
      </Button>
      <Button asChild size="sm" className="bg-primary text-primary-foreground hover:bg-primary/90 w-full uppercase tracking-wide font-semibold">
        <Link href="/sign-up">Get Started</Link>
      </Button>
    </div>
  );
}

/**
 * Renders the content of the mobile navigation sheet.
 */
function MobileNavContent({ hasClerk = true }: { hasClerk?: boolean }): ReactElement {
  return (
    <div className="flex flex-col gap-6 mt-8">
      {navLinks.map((link) => (
        <SheetClose asChild key={link.href}>
          {link.external ? (
            <a
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-base font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:text-white"
            >
              {link.label}
            </a>
          ) : (
            <Link href={link.href} className="text-base font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:text-white">
              {link.label}
            </Link>
          )}
        </SheetClose>
      ))}

      <div className="flex flex-col gap-4 pt-4 border-t border-border">
        {hasClerk ? (
          <>
            <Show when="signed-out">
              <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-white w-full justify-start uppercase tracking-wide">
                <Link href="/sign-in">Sign In</Link>
              </Button>
              <Button asChild size="sm" className="bg-primary text-primary-foreground hover:bg-primary/90 w-full uppercase tracking-wide font-semibold">
                <Link href="/sign-up">Get Started</Link>
              </Button>
            </Show>
            <Show when="signed-in">
              <MobileDashboardButton />
              <MobileMyFilesLink />
              <div className="flex items-center justify-start">
                <UserButton />
              </div>
            </Show>
          </>
        ) : (
          <FallbackMobileAuthButtons />
        )}
      </div>
    </div>
  );
}

/**
 * Site-wide header component with logo, navigation links, and Clerk authentication.
 * Shows dashboard button and user menu for signed-in users, sign-in/sign-up buttons for guests.
 * Includes a mobile sheet navigation with the same links.
 *
 * @param hasClerk - Whether Clerk authentication is available (defaults to true)
 */
export function Header({ hasClerk = true }: HeaderProps): ReactElement {
  return (
    <header className="sticky top-0 z-50 w-full border-b border-border bg-background">
      <div className="container mx-auto flex h-16 md:h-20 items-center justify-between px-4 md:px-10">
        <Link href="/" className="flex items-center">
          <div className="h-11 relative" style={{ width: '79px' }}>
            <Image
              src="/logo_bad2.png"
              alt="Huckleberry Art"
              fill
              style={{ objectFit: 'contain' }}
              className="brightness-0 invert"
              priority
            />
          </div>
        </Link>

        {/* Desktop Navigation */}
        <nav className="hidden md:flex items-center gap-8">
          {navLinks.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="text-sm font-medium uppercase tracking-wide text-muted-foreground transition-colors hover:text-white"
              {...(link.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
            >
              {link.label}
            </Link>
          ))}

          {hasClerk ? (
            <>
              <Show when="signed-out">
                <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-white hover:bg-white/10 uppercase tracking-wide text-xs">
                  <Link href="/sign-in">Sign In</Link>
                </Button>
                <Button asChild size="sm" className="bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide text-xs font-semibold">
                  <Link href="/sign-up">Get Started</Link>
                </Button>
              </Show>
              <Show when="signed-in">
                <DashboardButton />
                <MyFilesButton />
                <UserButton />
              </Show>
            </>
          ) : (
            <FallbackAuthButtons />
          )}
        </nav>

        {/* Mobile Navigation */}
        <Sheet>
          <SheetTrigger asChild className="md:hidden">
            <Button variant="ghost" size="icon" aria-label="Open menu" className="text-white hover:bg-white/10">
              <Menu className="h-6 w-6" />
            </Button>
          </SheetTrigger>
          <SheetContent side="right" className="bg-background border-border">
            <SheetHeader>
              <SheetTitle className="text-white">Menu</SheetTitle>
            </SheetHeader>
            <MobileNavContent hasClerk={hasClerk} />
          </SheetContent>
        </Sheet>
      </div>
    </header>
  );
}
