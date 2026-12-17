import { Page, P } from "./Terms";

/**
 * Privacy (prd-web.md 10): plainly states what this dashboard does and
 * does not collect. A guest token is either bound server-side to an
 * account session (opaque HttpOnly cookie) or kept in this tab's session
 * storage when pasted without an account; email OTP signs in accounts.
 * Server-side Pages Functions handle auth, accounts, settings, audit, and
 * the optional relay mount.
 */
export default function Privacy() {
  return (
    <Page title="Privacy">
      <P>
        This dashboard is a view into your own Vant pod. The page runs static
        code from this Pages deployment. Its server-side Pages Functions handle
        sign-in, accounts, dashboard settings, the audit log, and forwarding
        requests to your pod. The pod remains the authority for pod data.
      </P>
      <P>
        This project does not collect analytics, does not sell data, and does
        not share your brain content. Your pod is yours; what it stores is up
        to you.
      </P>
      <P>
        <strong>Pasted tokens.</strong> When you paste a guest token while
        signed in to a dashboard account, the bridge keeps the token on the
        server side with your account session. For a signed-in token binding,
        the browser holds only an opaque session id in a protected HttpOnly
        cookie that page scripts cannot read. Without an account session, the
        token stays in this tab&apos;s session storage, clears when the tab
        closes, and goes only to your pod through the bridge. The token is
        never logged and is never sent anywhere else. Operator seats use the
        same server-side binding and are short-lived.
      </P>
      <P>
        <strong>Saved profile.</strong> You can save this device&apos;s
        instance profile. It is sealed in this browser&apos;s IndexedDB under a
        non-extractable device key. The device key stays in the browser and
        cannot be exported by page script.
      </P>
      <P>
        <strong>Email sign-in.</strong> Your email address is used to send
        one-time sign-in codes and to derive a hashed account key. Codes are
        stored hashed and expire in about 10 minutes, and account sessions live
        in protected HttpOnly cookies. Your email is never used for analytics
        or shared. Set <strong>VANT_EMAIL_SALT</strong> in the hosting settings
        so account hashes are salted.
      </P>
      <P>
        <strong>Audit and code.</strong> The audit page shows this
        dashboard&apos;s own event log. It records sign-in results and
        refusals without emails, tokens, or session ids. The repo is open, so
        you can read exactly what the code does.
      </P>
    </Page>
  );
}
