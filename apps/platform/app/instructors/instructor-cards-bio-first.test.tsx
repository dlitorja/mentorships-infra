import React, { Suspense } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Product,
} from "@/lib/queries/convex/use-products";
import type { PublicInstructor } from "@/lib/queries/convex/use-instructors";
import { InstructorCarousel } from "../../components/instructors/instructor-carousel";
import { InstructorGrid } from "./instructor-grid";
import InstructorProfilePage from "./[slug]/page";

const mocks = vi.hoisted(() => ({
  instructors: [] as PublicInstructor[],
  products: [] as Product[],
  profile: null as PublicInstructor | null,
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
  useInstructorBySlug: () => ({ data: mocks.profile, isLoading: false }),
  useInstructorTestimonials: () => ({ data: [] }),
  useInstructorStudentResults: () => ({ data: [] }),
}));

vi.mock("@/lib/queries/convex/use-products", () => ({
  usePublicActiveProducts: () => ({ data: mocks.products }),
  useProductsByInstructor: () => ({ data: mocks.products }),
}));

vi.mock("@tanstack/react-query", () => ({
  useSuspenseQuery: () => ({ data: mocks.instructors }),
}));

vi.mock("@convex-dev/react-query", () => ({
  convexQuery: () => ({ queryKey: ["mock"], queryFn: async () => [] }),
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

const AVAILABLE: PublicInstructor = {
  _id: "inst_nino" as PublicInstructor["_id"],
  instructorId: "inst_nino",
  slug: "nino-vecia",
  name: "Nino Vecia",
  tagline: "Fantasy Illustrator",
  bio: "Available platform bio.",
  specialties: ["Illustration"],
  isActive: true,
  isListed: true,
  available: true,
  isCompletelySoldOut: false,
  oneOnOneInventory: 3,
  groupInventory: 0,
  useKajabiCheckout: true,
};

const SOLD_OUT: PublicInstructor = {
  _id: "inst_andrea" as PublicInstructor["_id"],
  instructorId: "inst_andrea",
  slug: "andrea-sipl",
  name: "Andrea Sipl",
  tagline: "Oil Painter",
  bio: "Sold-out platform bio.",
  specialties: ["Oil Painting"],
  isActive: true,
  isListed: true,
  available: true,
  isCompletelySoldOut: true,
  oneOnOneInventory: 0,
  groupInventory: 0,
  useKajabiCheckout: true,
};

const UNAVAILABLE: PublicInstructor = {
  _id: "inst_unavailable" as PublicInstructor["_id"],
  instructorId: "inst_unavailable",
  slug: "unavailable-test",
  name: "Unavailable Test",
  tagline: "Painting",
  isActive: false,
  isListed: true,
  available: false,
  isCompletelySoldOut: false,
  oneOnOneInventory: 3,
  groupInventory: 0,
  useKajabiCheckout: true,
};

const PRODUCTS: Product[] = [
  {
    _id: "prod_nino" as Product["_id"],
    instructorId: "inst_nino",
    title: "1-on-1 Mentorship",
    price: "600",
    currency: "USD",
    sessionsPerPack: 1,
    validityDays: 30,
    mentorshipType: "one-on-one",
    active: true,
  },
  {
    _id: "prod_andrea" as Product["_id"],
    instructorId: "inst_andrea",
    title: "1-on-1 Mentorship",
    price: "300",
    currency: "USD",
    sessionsPerPack: 1,
    validityDays: 30,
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
  mocks.profile = AVAILABLE;
});

afterEach(() => {
  cleanup();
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

describe("platform instructor cards are bio-first", () => {
  it("landing carousel shows View Bio and no purchase/checkout button for available, sold-out, and unavailable cards", () => {
    render(<InstructorCarousel />);

    expect(screen.getAllByText("View Bio")).toHaveLength(3);
    expect(
      screen.getAllByRole("link", { name: /View bio for/i })
    ).toHaveLength(3);
    assertOnlyBioLinks();
    expect(screen.getByText("$600 per month")).toBeTruthy();
    expect(screen.getAllByText("SOLD OUT").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Currently unavailable")).toBeTruthy();
  });

  it("instructor grid shows View Bio and no purchase/checkout button for available, sold-out, and unavailable cards", () => {
    render(<InstructorGrid />);

    expect(screen.getAllByText("View Bio")).toHaveLength(3);
    assertOnlyBioLinks();
    expect(screen.getByText("$600 per month")).toBeTruthy();
    expect(screen.getAllByText("SOLD OUT").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Currently unavailable")).toBeTruthy();
  });
});

async function renderProfile(slug: string): Promise<void> {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <InstructorProfilePage params={Promise.resolve({ slug })} />
      </Suspense>
    );
  });
}

describe("platform bio/detail page purchase options", () => {
  it("renders canonical Kajabi purchase link, monthly price, and spots for an available instructor", async () => {
    mocks.profile = AVAILABLE;
    await renderProfile("nino-vecia");

    const purchaseLink = await screen.findByRole("link", {
      name: /Purchase 1-on-1 Mentorship Subscription/i,
    });
    expect(purchaseLink.getAttribute("href")).toBe(
      "https://home.huckleberry.art/offers/shmUAkoC/checkout"
    );
    expect(purchaseLink.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("Purchase")).toBeTruthy();
    expect(
      screen.getByText("Purchases are handled securely on Kajabi.")
    ).toBeTruthy();
    expect(screen.getByText("1-on-1 Mentorships")).toBeTruthy();
    const priceParagraph = screen.getByText((_content, element) => {
      return (
        element?.tagName === "P" &&
        (element.textContent ?? "").replace(/\s+/g, " ").includes("$600 per month")
      );
    });
    expect(priceParagraph).toBeTruthy();
    expect(screen.getByText("3 spots available")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /waitlist/i })).toBeNull();
  });

  it("renders SOLD OUT and a waitlist link instead of a purchase link for a sold-out instructor", async () => {
    mocks.profile = SOLD_OUT;
    await renderProfile("andrea-sipl");

    expect(await screen.findByText("Purchase")).toBeTruthy();
    expect(screen.getByText("SOLD OUT")).toBeTruthy();
    const waitlistLink = screen.getByRole("link", {
      name: /Sign up for waitlist/i,
    });
    expect(waitlistLink.getAttribute("href")).toBe(
      "/waitlist?instructor=andrea-sipl&type=one-on-one"
    );
    expect(screen.queryByRole("link", { name: /Purchase 1-on-1/i })).toBeNull();
    for (const link of screen.queryAllByRole("link")) {
      expect(link.getAttribute("href") ?? "").not.toContain("/offers/");
    }
  });

  it("does not render purchase options for an inactive instructor", async () => {
    mocks.profile = UNAVAILABLE;
    await renderProfile("unavailable-test");

    expect(
      await screen.findByText(/isn.t currently accepting new students/i)
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Purchase 1-on-1/i })).toBeNull();
  });
});
