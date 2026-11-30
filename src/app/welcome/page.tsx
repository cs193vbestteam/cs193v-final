import { redirect } from "next/navigation";
import { Landing } from "@/components/Landing";
import { currentUser } from "@/lib/session";

export const metadata = { title: "Settle — your group chat is stuck. Settle it." };

/**
 * The first page, for someone who is signed in: "/" is their plans, so the wordmark in the header
 * brings them here to read what Settle is. Signed out, "/" is this page already.
 */
export default async function WelcomePage() {
  if (!(await currentUser())) redirect("/");
  return <Landing signedIn />;
}
