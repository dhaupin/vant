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
        This dashboard is a simple view into your own Vant pod. The page
        runs static code from this Pages deployment. Its only server-side
        part is the Worker function that connects your browser to your
        pod.
      </P>
      <P>
        This project does not collect analytics, does not sell data, and
        does not share your brain content. Your pod is yours; what it
        stores is up to you.
      </P>
      <P>
        <strong>Guest tokens.</strong> When you paste a guest token while
        signed in to a dashboard account, the bridge keeps it on the
        server side with your account session. It stores the token in a
        protected cookie (called HttpOnly) that page scripts cannot read.
        Without an account session, the token stays in this tab's session
        storage and goes only to your pod through the bridge. In both
        cases, the token is never logged and is never sent anywhere else.
      </P>
      <P>
        <strong>Email sign-in.</strong> Your email address is used only
        for one-time sign-in codes. Codes are stored hashed and expire in
        minutes, and account sessions live in protected HttpOnly cookies.
        Your email is never used for analytics or shared.
      </P>
      <P>
        <strong>Audit and code.</strong> The audit page shows this
        dashboard's own event log. It records sign-in results and
        refusals without emails, tokens, or session ids. The repo is open,
        so you can read exactly what the code does.
      </P>
    </Page>
  );
}
