This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

### Environment Variables

Huckleberry Drive is deployed as a Next.js multi-zone under
`https://mentorships.huckleberry.art/drive`. `basePath` is set to `/drive`.

Required environment variables (names only — values come from the owning
dashboard):

- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` / `CLERK_SECRET_KEY` — must be the keys
  of the **Huckleberry Art Mentorships** Clerk instance (the same instance
  apps/platform uses), not a Drive-specific instance.
- `NEXT_PUBLIC_DRIVE_CANONICAL_ORIGIN` — origin that hosts the zone, e.g.
  `https://mentorships.huckleberry.art`. Direct visits to the zone's own
  deployment hostnames redirect here.
- `NEXT_PUBLIC_DRIVE_BASE_URL` — optional absolute zone base URL. Defaults to
  `${NEXT_PUBLIC_DRIVE_CANONICAL_ORIGIN}/drive`.
- `NEXT_PUBLIC_TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`

`apps/platform` proxies `/drive/*` to this deployment. Set `DRIVE_ZONE_URL` on
the platform project to the Drive **branch/deployment alias** (no trailing
slash). Do not use `drive.huckleberry.art` or
`mentorships-infra-huckleberry-drive.vercel.app`: those hostnames redirect to
`/drive`, and the platform build rejects them to avoid a rewrite/redirect loop.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
