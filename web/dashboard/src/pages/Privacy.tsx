import { Page, P } from "./Terms";

/**
 * Privacy (prd-web.md 10): plainly states what this dashboard does and
 * does not collect. A guest token is either bound server-side to an
 * account session (HttpOnly cookie) or kept in this tab's session
 * storage when pasted without an account; email OTP signs in accounts.
 */
export default function Privacy() {
  return (
    <Page title="Privacy">
      <P>
        The dashboard is a thin window onto YOUR Vant pod. It runs static
        code from this Pages deployment; its only server-side part is the
        Worker function bridging your browser to your pod.
      </P>
      <P>
        This project does NOT collect analytics, does NOT sell data, and
        does NOT share your brain content. Your pod is yours; what it
        stores is up to you.
      </P>
      <P>
        Guest tokens: when you paste a guest token while signed in to a
        dashboard account, the bridge binds it to that account session
        SERVER-SIDE and stores it in an HttpOnly cookie, so the page's
        scripts never keep a copy. Without an account session, the token
        stays in this tab's session storage and is sent only to your pod
        through the bridge. Either way it is never logged and never sent
        to anyone else.
      </P>
      <P>
        Email sign-in: your email address is used only for one-time
        sign-in codes. Codes are stored hashed and expire in minutes, and
        account sessions live in HttpOnly cookies. Your email is never
        used for analytics or shared.
      </P>
      <P>
        Questions: the audit page shows this dashboard's own event
        ledger, which records auth outcomes and refusals without emails,
        tokens, or session ids. The repo is open, so you can read exactly
        what the code does.
      </P>
    </Page>
  );
}
