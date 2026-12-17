import { describe, expect, it } from "vitest";
import {
  KAJABI_INSTRUCTOR_OFFERS,
  getKajabiOneOnOneBillingInterval,
  isCanonicalKajabiOfferUrl,
  isTestPackProductTitle,
  resolveKajabiOffers,
} from "./offers";

describe("canonical Kajabi instructor offers", () => {
  it("routes every mapped offer to home.huckleberry.art, never mykajabi.com", () => {
    const slugs = Object.keys(KAJABI_INSTRUCTOR_OFFERS);
    expect(slugs.length).toBeGreaterThan(0);

    for (const slug of slugs) {
      const offers = resolveKajabiOffers(slug);
      const urls = [offers.oneOnOne, offers.group].filter(
        (url): url is string => Boolean(url)
      );
      expect(urls.length, `${slug} should have at least one offer`).toBeGreaterThan(0);
      for (const url of urls) {
        expect(isCanonicalKajabiOfferUrl(url)).toBe(true);
        expect(url.startsWith("https://home.huckleberry.art/offers/")).toBe(true);
        expect(url).not.toContain("mykajabi");
      }
    }
  });

  it("routes Nino Vecia to his canonical Kajabi checkout", () => {
    expect(resolveKajabiOffers("nino-vecia")).toEqual({
      oneOnOne: "https://home.huckleberry.art/offers/shmUAkoC/checkout",
    });
  });

  it("fixes cedarcia with the canonical checkout path and case", () => {
    expect(resolveKajabiOffers("cedarcia")).toEqual({
      oneOnOne: "https://home.huckleberry.art/offers/mrebEeAF/checkout",
    });
  });

  it("routes Jeszika Le Vye to her monthly subscription checkout", () => {
    expect(resolveKajabiOffers("jeszika-le-vye")).toEqual({
      oneOnOne: "https://home.huckleberry.art/offers/hVpGToUo/checkout",
    });
    expect(getKajabiOneOnOneBillingInterval("jeszika-le-vye")).toBe("month");
  });

  it("treats every mapped public 1-on-1 offer as monthly", () => {
    for (const slug of Object.keys(KAJABI_INSTRUCTOR_OFFERS)) {
      expect(getKajabiOneOnOneBillingInterval(slug), slug).toBe("month");
    }
  });

  it("rejects mykajabi and non-home hosts", () => {
    expect(
      isCanonicalKajabiOfferUrl(
        "https://huckleberryart.mykajabi.com/offers/abc/checkout"
      )
    ).toBe(false);
    expect(
      isCanonicalKajabiOfferUrl(
        "https://home.huckleberry.art/courses/abc"
      )
    ).toBe(false);
    expect(isCanonicalKajabiOfferUrl("http://home.huckleberry.art/offers/abc")).toBe(
      false
    );
  });

  it("uses a valid database fallback only for unmapped instructors", () => {
    expect(
      resolveKajabiOffers("new-instructor", {
        oneOnOne: "https://home.huckleberry.art/offers/newOffer/checkout",
        group: "https://huckleberryart.mykajabi.com/offers/group/checkout",
      })
    ).toEqual({
      oneOnOne: "https://home.huckleberry.art/offers/newOffer/checkout",
    });
  });

  it("prefers canonical offers over malformed database URLs", () => {
    expect(
      resolveKajabiOffers("nino-vecia", {
        oneOnOne: "https://huckleberryart.mykajabi.com/offers/bad",
      })
    ).toEqual({
      oneOnOne: "https://home.huckleberry.art/offers/shmUAkoC/checkout",
    });
  });
});

describe("test-pack product title guard", () => {
  it("detects active test and smoke pack titles", () => {
    expect(isTestPackProductTitle("Test 1-on-1 Pack (nino-vecia)")).toBe(true);
    expect(isTestPackProductTitle("$5 Staging Test Pack")).toBe(true);
    expect(isTestPackProductTitle("PayPal Test Pack - $5")).toBe(true);
    expect(isTestPackProductTitle("$5 Live Smoke Pack")).toBe(true);
  });

  it("allows normal mentorship product titles", () => {
    expect(isTestPackProductTitle("1-on-1 Mentorship")).toBe(false);
    expect(isTestPackProductTitle("Group Mentorship")).toBe(false);
  });
});
