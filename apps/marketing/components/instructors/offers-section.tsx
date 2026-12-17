"use client";

import { useEffect, useState } from "react";
import { OfferButton } from "./offer-button";

interface InventoryStatus {
  one_on_one_inventory: number;
  group_inventory: number;
}

interface OffersSectionProps {
  offers: Array<{
    kind: "oneOnOne" | "group";
    label: string;
    url: string;
    active?: boolean;
    priceLabel?: string;
  }>;
  instructorSlug: string;
}

function renderSpotsAvailable(spots: number): React.ReactElement {
  if (spots === 0) {
    return <p className="text-sm font-bold text-red-500 mt-1">SOLD OUT</p>;
  }
  if (spots === 1) {
    return <p className="text-sm font-bold text-red-500 mt-1">ONLY 1 SPOT LEFT</p>;
  }
  if (spots === 2) {
    return <p className="text-sm font-bold text-red-500 mt-1">ONLY 2 SPOTS LEFT</p>;
  }
  return (
    <p className="text-sm text-muted-foreground mt-1">{spots} spots available</p>
  );
}

export function OffersSection({ offers, instructorSlug }: OffersSectionProps) {
  const [inventory, setInventory] = useState<InventoryStatus | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function fetchInventory() {
      try {
        const response = await fetch(`/api/instructor/inventory?slug=${instructorSlug}`);
        if (response.ok) {
          const data = await response.json();
          setInventory(data);
        }
      } catch (error) {
        console.error("Failed to fetch inventory:", error);
      } finally {
        setLoading(false);
      }
    }

    fetchInventory();
  }, [instructorSlug]);

  const activeOffers = offers.filter((offer) => offer.active !== false);

  const showAprilMessage = activeOffers.length === 0 && instructorSlug === "kim-myatt";

  if (loading) {
    return (
      <div>
        <p className="text-white/70 text-sm">Loading...</p>
      </div>
    );
  }

  return (
    <div>
      <p className="text-white/70 mb-4 text-sm">
        Purchases are handled on Kajabi. You&apos;ll be redirected to an external checkout.
      </p>

      <div className="space-y-3">
        {activeOffers.map((offer) => {
          const spots =
            offer.kind === "oneOnOne"
              ? inventory?.one_on_one_inventory ?? 0
              : inventory?.group_inventory ?? 0;
          return (
            <div key={offer.kind}>
              {spots > 0 && offer.priceLabel ? (
                <p className="text-sm text-white/80">
                  <span className="font-semibold">
                    {offer.kind === "oneOnOne" ? "1-on-1 Mentorships" : "Group Mentorships"}
                  </span>{" "}
                  — {offer.priceLabel}
                </p>
              ) : null}
              {spots > 0 ? renderSpotsAvailable(spots) : null}
              <div className="mt-3">
                <OfferButton
                  kind={offer.kind}
                  label={offer.label}
                  url={offer.url}
                  instructorSlug={instructorSlug}
                  inventory={{
                    oneOnOne: inventory?.one_on_one_inventory ?? 0,
                    group: inventory?.group_inventory ?? 0,
                  }}
                />
              </div>
            </div>
          );
        })}

        {showAprilMessage && (
          <div className="p-4 bg-card rounded-lg border border-border">
            <p className="text-white/70 text-sm">
              This instructor will be available for mentorship soon.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
