import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Header } from "./header";

const clerkState = vi.hoisted(() => ({
  signedIn: false,
  user: null as { publicMetadata?: { role?: unknown } } | null,
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: () => ({
    user: clerkState.signedIn ? clerkState.user : null,
    isLoaded: true,
  }),
  Show: ({
    when,
    children,
  }: {
    when: "signed-in" | "signed-out";
    children?: React.ReactNode;
  }) => {
    const shouldShow =
      when === "signed-in" ? clerkState.signedIn : !clerkState.signedIn;
    return shouldShow
      ? React.createElement(React.Fragment, null, children)
      : null;
  },
  UserButton: () =>
    React.createElement("div", { "data-testid": "user-button" }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    className,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
    className?: string;
    [key: string]: unknown;
  }) => {
    const safeRest: Record<string, unknown> = { ...rest };
    for (const key of ["prefetch", "replace", "scroll", "passHref"]) {
      delete safeRest[key];
    }
    return React.createElement(
      "a",
      { href, className, ...safeRest },
      children
    );
  },
}));

vi.mock("next/image", () => ({
  default: ({
    src,
    alt,
  }: {
    src?: string | { src?: string };
    alt?: string;
  }) => {
    const resolvedSrc =
      typeof src === "string" ? src : (src?.src ?? "/logo_bad2.png");
    return React.createElement("img", { src: resolvedSrc, alt: alt ?? "" });
  },
}));

function expectNoGetStartedAnywhere(): void {
  expect(screen.queryByText(/Get Started/i)).toBeNull();
  expect(screen.queryByRole("link", { name: /Get Started/i })).toBeNull();
  expect(document.querySelector('a[href="/sign-up"]')).toBeNull();
  expect(document.body.textContent ?? "").not.toMatch(/Get Started/i);
}

function getDesktopHeader(): HTMLElement {
  const header = document.querySelector("header");
  if (!header) throw new Error("Header not rendered");
  return header;
}

async function openMobileMenu(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
  const dialog = await screen.findByRole("dialog");
  return dialog;
}

beforeEach(() => {
  clerkState.signedIn = false;
  clerkState.user = null;
});

afterEach(() => {
  cleanup();
});

describe("platform top nav Get Started removal", () => {
  it("Clerk signed-out desktop keeps Sign In and Instructors and has no Get Started/sign-up CTA", () => {
    render(<Header />);

    const header = getDesktopHeader();
    expect(
      within(header).getByRole("link", { name: /Huckleberry Art/i })
    ).toHaveAttribute("href", "/");
    expect(
      within(header).getByRole("link", { name: "Instructors" })
    ).toHaveAttribute("href", "/instructors");
    expect(
      within(header).getByRole("link", { name: "Sign In" })
    ).toHaveAttribute("href", "/sign-in");
    expectNoGetStartedAnywhere();
  });

  it("Clerk signed-out mobile sheet keeps Sign In and Instructors and has no Get Started/sign-up CTA", async () => {
    render(<Header />);
    const dialog = await openMobileMenu();

    expect(
      within(dialog).getByRole("link", { name: "Instructors" })
    ).toHaveAttribute("href", "/instructors");
    expect(
      within(dialog).getByRole("link", { name: "Sign In" })
    ).toHaveAttribute("href", "/sign-in");
    expectNoGetStartedAnywhere();
  });

  it("no-Clerk fallback desktop keeps Sign In and Instructors and has no Get Started/sign-up CTA", () => {
    render(<Header hasClerk={false} />);

    const header = getDesktopHeader();
    expect(
      within(header).getByRole("link", { name: "Instructors" })
    ).toHaveAttribute("href", "/instructors");
    expect(
      within(header).getByRole("link", { name: "Sign In" })
    ).toHaveAttribute("href", "/sign-in");
    expectNoGetStartedAnywhere();
  });

  it("no-Clerk fallback mobile sheet keeps Sign In and Instructors and has no Get Started/sign-up CTA", async () => {
    render(<Header hasClerk={false} />);
    const dialog = await openMobileMenu();

    expect(
      within(dialog).getByRole("link", { name: "Instructors" })
    ).toHaveAttribute("href", "/instructors");
    expect(
      within(dialog).getByRole("link", { name: "Sign In" })
    ).toHaveAttribute("href", "/sign-in");
    expectNoGetStartedAnywhere();
  });

  it("signed-in Clerk desktop preserves Dashboard, My Files, UserButton and Instructors with no Sign In/Get Started", () => {
    clerkState.signedIn = true;
    clerkState.user = { publicMetadata: { role: "instructor" } };
    render(<Header />);

    const header = getDesktopHeader();
    expect(
      within(header).getByRole("link", { name: "Instructors" })
    ).toHaveAttribute("href", "/instructors");
    expect(
      within(header).getByRole("link", { name: "Dashboard" })
    ).toHaveAttribute("href", "/instructor/dashboard");
    const myFiles = within(header).getByRole("link", { name: "My Files" });
    expect(myFiles.getAttribute("href")).toMatch(
      /^(https:\/\/drive\.huckleberry\.art|\/drive)$/
    );
    expect(within(header).getByTestId("user-button")).toBeTruthy();
    expect(within(header).queryByRole("link", { name: "Sign In" })).toBeNull();
    expectNoGetStartedAnywhere();
  });

  it("signed-in Clerk mobile sheet preserves Dashboard, My Files, UserButton and Instructors with no Sign In/Get Started", async () => {
    clerkState.signedIn = true;
    clerkState.user = { publicMetadata: { role: "admin" } };
    render(<Header />);
    const dialog = await openMobileMenu();

    expect(
      within(dialog).getByRole("link", { name: "Instructors" })
    ).toHaveAttribute("href", "/instructors");
    expect(
      within(dialog).getByRole("link", { name: "Dashboard" })
    ).toHaveAttribute("href", "/admin");
    expect(
      within(dialog).getByRole("link", { name: "My Files" })
    ).toBeTruthy();
    expect(within(dialog).getByTestId("user-button")).toBeTruthy();
    expect(within(dialog).queryByRole("link", { name: "Sign In" })).toBeNull();
    expectNoGetStartedAnywhere();
  });
});
