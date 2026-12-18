/**
 * Keyboard users can jump past the top bar and sidebar to the page content.
 * The link stays off-screen until it receives focus.
 */
export function SkipLink() {
  return (
    <a
      href="#main"
      data-testid="skip-link"
      className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:border focus:border-line focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:text-ink focus:shadow-lg"
    >
      Skip to main content
    </a>
  );
}
