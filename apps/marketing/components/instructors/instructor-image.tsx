"use client";

import { useEffect, useState } from "react";
import Image from "next/image";

const PLACEHOLDER = "/placeholder-instructor.svg";

interface InstructorImageProps {
  src?: string | null;
  alt: string;
  priority?: boolean;
  sizes?: string;
  className?: string;
}

/**
 * Convex-backed profile image with a local placeholder fallback. Convex
 * storage URLs can 404 after a file is replaced or removed; without the
 * fallback a stale row renders a broken image on the roster.
 */
export function InstructorImage({
  src,
  alt,
  priority,
  sizes = "(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw",
  className = "object-cover",
}: InstructorImageProps): React.JSX.Element {
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [src]);

  return (
    <Image
      src={hasError || !src ? PLACEHOLDER : src}
      alt={alt}
      fill
      className={className}
      sizes={sizes}
      priority={priority}
      onError={() => setHasError(true)}
    />
  );
}
