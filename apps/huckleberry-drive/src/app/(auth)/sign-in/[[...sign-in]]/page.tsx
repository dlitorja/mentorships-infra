import { SignIn } from "@clerk/nextjs";
import { withDriveBasePath } from "@/lib/drive-urls";

export default function SignInPage() {
  return (
    <div className="flex min-h-screen items-center justify-center">
      {/* Clerk's path routing compares this path with the browser pathname.
          `usePathname()` drops the Next basePath, so without the explicit
          `/drive` prefix the component mounts at `/drive/sign-in` but believes
          it is not on the sign-in route and renders nothing. */}
      <SignIn path={withDriveBasePath("/sign-in")} />
    </div>
  );
}
