import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/lib/lilmd";

/**
 * lilmd pins (wave 19.28): the homebrew markdown renderer's subset is the
 * contract — headings, lists, fences, quotes, rules, inline vocabulary,
 * and the escape-everything law (markdown carries zero HTML trust; a
 * weekly <script> in copy renders as ITS TEXT).
 */
describe("lilmd: the lander renderer's laws", () => {
  it("escapes hostile markup in prose before anything renders", () => {
    const out = renderMarkdown("<script>alert(1)</script> & <img src=x onerror=y>");
    expect(out).toContain("&lt;script&gt;");
    expect(out).not.toContain("<script");
    expect(out).toContain("&amp;");
  });

  it("renders the stated vocabulary: headings, rules, quotes, both lists", () => {
    const out = renderMarkdown(
      ["# Title", "", "> quoted", "", "- one", "- two", "", "1. first", "2. second", "", "---"].join("\n"),
    );
    expect(out).toContain("<h1>Title</h1>");
    expect(out).toContain("<blockquote>quoted</blockquote>");
    expect(out).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(out).toContain("<ol><li>first</li><li>second</li></ol>");
    expect(out).toContain("<hr />");
  });

  it("fenced code keeps its bytes escaped and closes itself", () => {
    const out = renderMarkdown("```js\nconst a = \"<b>\";\n```");
    expect(out).toContain("<pre>");
    expect(out).toContain("&quot;&lt;b&gt;&quot;");
    expect(out).toContain('class="language-js"');
  });

  it("inline vocabulary: code, bold, italics, links, images", () => {
    const out = renderMarkdown("run `vant` — **bold** and *italic*");
    expect(out).toContain("<code>vant</code>");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<em>italic</em>");
    const link = renderMarkdown("[hooks](https://vant.site/docs)");
    expect(link).toContain('<a href="https://vant.site/docs" rel="noopener">hooks</a>');
    const img = renderMarkdown("![logo](https://vant.site/logo.png)");
    expect(img).toContain('<img src="https://vant.site/logo.png"');
  });

  it("vetoes non-http(s) targets: javascript:/data: stay plain text", () => {
    const out = renderMarkdown("[click](javascript:alert(1))");
    expect(out).not.toContain("</a>");
    expect(out).toContain("click");
    expect(out).not.toContain("javascript:");
  });

  it("escapes a link/image target exactly ONCE (an & in a query survives the round trip)", () => {
    // the inline pass escapes the whole line first; the URL vet used to
    // escape the already-escaped target again, so ?a=1&b=2 shipped as
    // href="...?a=1&amp;amp;b=2" and the browser followed ?a=1&amp;b=2
    const link = renderMarkdown("[q](https://vant.site/s?a=1&b=2)");
    expect(link).toContain('<a href="https://vant.site/s?a=1&amp;b=2" rel="noopener">q</a>');
    expect(link).not.toContain("&amp;amp;");
    const img = renderMarkdown("![x](https://vant.site/i.png?w=1&h=2)");
    expect(img).toContain('<img src="https://vant.site/i.png?w=1&amp;h=2"');
    expect(img).not.toContain("&amp;amp;");
    // a vetoed image keeps its alt text, escaped once
    const vetoed = renderMarkdown("![fish & chips](javascript:alert(1))");
    expect(vetoed).toContain("fish &amp; chips");
    expect(vetoed).not.toContain("&amp;amp;");
    expect(vetoed).not.toContain("<img");
  });

  it("paragraphs split on blank lines; soft breaks ride <br />", () => {
    const out = renderMarkdown("line one\nline two\n\npara two");
    expect(out).toContain("line one<br />line two");
    expect(out).toContain("<p>para two</p>");
  });

  it("inline code stays literal: markdown inside backticks never becomes markup or a fetch", () => {
    const bold = renderMarkdown("`**not bold**`");
    expect(bold).toContain("<code>**not bold**</code>");
    expect(bold).not.toContain("<strong>");

    const link = renderMarkdown("`[x](https://vant.site/track)`");
    expect(link).toContain("<code>[x](https://vant.site/track)</code>");
    expect(link).not.toContain("<a ");

    const img = renderMarkdown("`![p](https://vant.site/pixel.png)`");
    expect(img).toContain("<code>![p](https://vant.site/pixel.png)</code>");
    expect(img).not.toContain("<img");
  });

  it("inline rules still compose around code spans (controls)", () => {
    expect(renderMarkdown("**`vant`**")).toContain("<strong><code>vant</code></strong>");
    expect(renderMarkdown("[run `vant`](https://vant.site)")).toContain(
      '<a href="https://vant.site" rel="noopener">run <code>vant</code></a>',
    );
    const alt = renderMarkdown("![`a`](https://vant.site/i.png)");
    expect(alt).toContain('alt="a"');
    expect(alt).not.toContain('alt="<code>');
  });
});
