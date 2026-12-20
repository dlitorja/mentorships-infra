import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { PublicProduct, PublicInstructorProfile } from "@/lib/instructors-public";
import type { PublicInstructor } from "@/lib/queries/convex/use-instructors";
import { InstructorCarousel } from "../../components/instructors/instructor-carousel";
import InstructorsPage from "../../app/instructors/page";
import InstructorProfilePage from "../../app/instructors/[slug]/page";

type MockInstructor = PublicInstructor & PublicInstructorProfile;

const mocks = vi.hoisted(() => ({
  instructors: [] as MockInstructor[],
  products: [] as PublicProduct[],
  profiles: {} as Record<string, PublicInstructorProfile | null>,
  inventoryBySlug: {} as Record<string, number>,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

vi.mock("@/lib/queries/convex/use-instructors", () => ({
  usePublicInstructors: () => ({
    data: mocks.instructors,
    isLoading: false,
    isError: false,
    error: null,
  }),
  usePublicActiveProducts: () => ({
    data: mocks.products,
    isLoading: false,
  }),
}));

vi.mock("@/lib/instructors-public", () => ({
  fetchPublicInstructors: vi.fn(async () => mocks.instructors),
  fetchPublicInstructorBySlug: vi.fn(
    async (slug: string) => mocks.profiles[slug] ?? null
  ),
  fetchPublicProductsByInstructorId: vi.fn(async () => mocks.products),
  fetchPublicTestimonialsByInstructorSlug: vi.fn(async () => []),
  fetchPublicStudentResultsByInstructorSlug: vi.fn(async () => []),
  getInstructorNavigation: vi.fn(() => ({
    next: null,
    previous: null,
    currentIndex: 1,
    totalCount: 1,
  })),
}));

vi.mock("@/components/ui/carousel", () => ({
  Carousel: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  CarouselContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  CarouselItem: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
  CarouselPrevious: () => null,
  CarouselNext: () => null,
}));

vi.mock("@/components/instructors/portfolio-gallery", () => ({
  PortfolioGallery: () => null,
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ isSuccess: true, data: false, isError: false }),
}));

vi.mock("@convex-dev/react-query", () => ({
  convexQuery: () => ({ queryKey: ["mock"], queryFn: async () => false }),
}));

vi.mock("@/lib/queries/convex", () => ({
  useAddToWaitlist: () => ({
    mutateAsync: vi.fn(async () => ({ success: true })),
    isPending: false,
  }),
}));

const AVAILABLE: MockInstructor = {
  _id: "inst_available" as PublicInstructor["_id"],
  _creationTime: 1,
  instructorId: "inst_available",
  slug: "amara-test",
  name: "Amara Test",
  tagline: "Concept Art Instructor",
  bio: "Available bio copy.",
  specialties: ["Concept Art"],
  isActive: true,
  isListed: true,
  available: true,
  isCompletelySoldOut: false,
  oneOnOneInventory: 2,
  groupInventory: 0,
  useKajabiCheckout: true,
  kajabiCheckoutUrlOneOnOne:
    "https://home.huckleberry.art/offers/AMARATest/checkout",
};

const SOLD_OUT: MockInstructor = {
  _id: "inst_soldout" as PublicInstructor["_id"],
  _creationTime: 1,
  instructorId: "inst_soldout",
  slug: "soldout-test",
  name: "Soldout Test",
  tagline: "Illustration Instructor",
  isActive: true,
  isListed: true,
  available: true,
  isCompletelySoldOut: true,
  oneOnOneInventory: 0,
  groupInventory: 0,
  useKajabiCheckout: true,
  kajabiCheckoutUrlOneOnOne:
    "https://home.huckleberry.art/offers/SOLDOUTTest/checkout",
};

const UNAVAILABLE: MockInstructor = {
  _id: "inst_unavailable" as PublicInstructor["_id"],
  _creationTime: 1,
  instructorId: "inst_unavailable",
  slug: "unavailable-test",
  name: "Unavailable Test",
  tagline: "Painting Instructor",
  isActive: false,
  isListed: true,
  available: false,
  isCompletelySoldOut: false,
  oneOnOneInventory: 3,
  groupInventory: 0,
  useKajabiCheckout: true,
  kajabiCheckoutUrlOneOnOne:
    "https://home.huckleberry.art/offers/UNAVAILABLE/checkout",
};

const PRODUCTS: PublicProduct[] = [
  {
    _id: "prod_available",
    instructorId: "inst_available",
    title: "1-on-1 Mentorship",
    price: "400",
    currency: "USD",
    sessionsPerPack: 1,
    mentorshipType: "one-on-one",
    active: true,
  },
];

beforeAll(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }
});

beforeEach(() => {
  mocks.instructors = [AVAILABLE, SOLD_OUT, UNAVAILABLE];
  mocks.products = PRODUCTS;
  mocks.profiles = {
    "amara-test": AVAILABLE,
    "soldout-test": SOLD_OUT,
    "unavailable-test": UNAVAILABLE,
  };
  mocks.inventoryBySlug = {
    "amara-test": 2,
    "soldout-test": 0,
    "unavailable-test": 3,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const slug = url.searchParams.get("slug") ?? "";
      return {
        ok: true,
        json: async () => ({
          one_on_one_inventory: mocks.inventoryBySlug[slug] ?? 0,
          group_inventory: 0,
        }),
      } as Response;
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function assertOnlyBioLinks(): void {
  const links = screen.getAllByRole("link");
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) {
    const href = link.getAttribute("href") ?? "";
    expect(href).toMatch(/^\/instructors\//);
    expect(href).not.toContain("/offers/");
  }
  expect(screen.queryByText(/Purchase 1-on-1/i)).toBeNull();
  expect(screen.queryByText(/Buy 1-on-1/i)).toBeNull();
  expect(screen.queryByText(/Purchase Group/i)).toBeNull();
}

describe("marketing instructor cards are bio-first", () => {
  it("carousel shows View Bio and no purchase/checkout button for available, sold-out, and unavailable cards", () => {
    render(<InstructorCarousel />);

    expect(screen.getAllByText("View Bio")).toHaveLength(3);
    expect(
      screen.getAllByRole("link", { name: /View bio for/i })
    ).toHaveLength(3);
    assertOnlyBioLinks();
    expect(screen.getByText("$400 per month")).toBeTruthy();
    expect(screen.getAllByText("SOLD OUT").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Currently unavailable")).toBeTruthy();
  });

  it("instructor listing page uses View Bio cards without checkout links", async () => {
    const ui = await InstructorsPage();
    render(ui);

    expect(screen.getAllByText("View Bio")).toHaveLength(3);
    assertOnlyBioLinks();
    expect(screen.getAllByText("SOLD OUT").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("UNAVAILABLE").length).toBeGreaterThanOrEqual(1);
  });
});

describe("marketing bio/detail page purchase options", () => {
  it("renders clear canonical Kajabi purchase option, price point, and availability for an available instructor", async () => {
    const ui = await InstructorProfilePage({
      params: Promise.resolve({ slug: "amara-test" }),
    });
    render(ui);

    const purchaseLink = await screen.findByRole("link", {
      name: /Purchase 1-on-1 Mentorship Subscription/i,
    });
    expect(purchaseLink.getAttribute("href")).toBe(
      "https://home.huckleberry.art/offers/AMARATest/checkout"
    );
    expect(purchaseLink.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("Purchase")).toBeTruthy();
    expect(screen.getByText(/Purchases are handled on Kajabi/i)).toBeTruthy();
    expect(screen.getByText("1-on-1 Mentorships")).toBeTruthy();
    const priceParagraph = screen.getByText((_content, element) => {
      return (
        element?.tagName === "P" &&
        (element.textContent ?? "").replace(/\s+/g, " ").includes("$400 per month")
      );
    });
    expect(priceParagraph).toBeTruthy();
    expect(screen.getByText("ONLY 2 SPOTS LEFT")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Join Waitlist/i })).toBeNull();
  });

  it("renders sold-out status and waitlist flow instead of a purchase link for a sold-out instructor", async () => {
    const ui = await InstructorProfilePage({
      params: Promise.resolve({ slug: "soldout-test" }),
    });
    render(ui);

    expect(await screen.findByText("Sold Out")).toBeTruthy();
    const waitlistButton = screen.getByRole("button", { name: /Join Waitlist/i });
    expect(waitlistButton).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Purchase 1-on-1/i })).toBeNull();
    for (const link of screen.queryAllByRole("link")) {
      expect(link.getAttribute("href") ?? "").not.toContain("/offers/");
    }

    fireEvent.click(waitlistButton);
    expect(await screen.findByText("Email")).toBeTruthy();
  });

  it("shows unavailable state without a purchase option for an inactive instructor", async () => {
    const ui = await InstructorProfilePage({
      params: Promise.resolve({ slug: "unavailable-test" }),
    });
    render(ui);

    expect(await screen.findByText("Purchasing will be available soon.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Purchase 1-on-1/i })).toBeNull();
  });
});
