import Image from 'next/image';
import { FEATURE_GATES } from '@/lib/pricing-public';
import { getVisibleSupportedPartners } from '@/lib/partners';

const CHROME_STORE_SEARCH =
  'https://chrome.google.com/webstore/search/CannabisSage';

export default function HomePage() {
  const supported = getVisibleSupportedPartners();

  return (
    <>
      <header className="site-header">
        <a className="brand" href="/">
          CannabisSage
        </a>
        <nav className="nav-links">
          <a href="#proof">See it work</a>
          <a href="#supported">Supported</a>
          <a href="#why-pro">Why Pro</a>
          <a href="#roadmap">Roadmap</a>
          <a href="#pricing">Pricing</a>
          <a href="/account">Activate</a>
        </nav>
      </header>

      <section className="hero">
        <div className="hero-inner">
          <p className="hero-eyebrow">Chrome extension · supported dispensary menus</p>
          <h1 className="brand-hero">Shop menus with chemistry on the page—not buried in every PDP.</h1>
          <p>
            CannabisSage surfaces retailer-published cannabinoid and terpene data while you browse.
            Compare picks, spot value badges, and (with Pro) filter and match your taste map—without
            opening ten product tabs.
          </p>
          <div className="cta-row">
            <a
              className="btn btn-primary"
              href={CHROME_STORE_SEARCH}
              target="_blank"
              rel="noopener noreferrer"
            >
              Get the extension
            </a>
            <a className="btn btn-ghost" href="#pricing">
              Pro: coming soon
            </a>
          </div>
          <p className="hero-footnote muted-on-dark">
            Chrome Web Store listing coming soon — search link above until publish. Already subscribed?{' '}
            <a href="/account">Activate your key</a> in the popup.
          </p>
        </div>
      </section>

      <div className="trust-strip" role="note">
        <p>
          <strong>Not medical advice.</strong> Retailer-published data only. Cards are never
          collected in the extension. · <a href="/privacy">Privacy</a>
        </p>
      </div>

      <section className="section" id="proof">
        <h2>See it on a real menu</h2>
        <p>Screenshots from supported dispensary sites. Captions describe shopping workflow only.</p>
        <div className="proof-grid">
          <figure className="proof-card">
            <Image
              src="/screenshots/listing.png"
              alt="Product listing with CannabisSage badges and compare controls"
              width={960}
              height={540}
              className="proof-shot"
              priority
            />
            <figcaption>
              <strong>Listing view</strong> — THC and terpene badges on each card, plus compare
              without leaving the grid.
            </figcaption>
          </figure>
          <figure className="proof-card">
            <Image
              src="/screenshots/pdp.png"
              alt="Product detail page with floating chemistry panel and compare button"
              width={960}
              height={540}
              className="proof-shot"
            />
            <figcaption>
              <strong>Product page</strong> — Floating chem panel (cannabinoids and primary terps). The
              retailer&apos;s product title stays on the page.
            </figcaption>
          </figure>
          <figure className="proof-card">
            <Image
              src="/screenshots/popup.png"
              alt="Extension popup with taste map preferences and upgrade path"
              width={960}
              height={540}
              className="proof-shot"
            />
            <figcaption>
              <strong>Taste map &amp; upgrade</strong> — Set terpene preferences locally; Pro unlocks map
              match on listings.
            </figcaption>
          </figure>
        </div>
      </section>

      <section className="section section-alt" id="supported" aria-labelledby="supported-heading">
        <h2 id="supported-heading">Supported</h2>
        <p>
          Menus we list here come from the public partner registry — hostnames ops controls, not a
          name claimed by an adapter. Retailer-published chemistry only.
        </p>
        {supported.length ? (
          <ul className="supported-list">
            {supported.map((partner) => (
              <li key={partner.host}>
                <a href={`https://${partner.host}`} rel="noopener noreferrer">
                  {partner.displayName}
                </a>
                {partner.status === 'verified' ? (
                  <span className="supported-badge">Verified</span>
                ) : (
                  <span className="supported-quiet">Community adapter</span>
                )}
                <span className="supported-host">{partner.host}</span>
                {partner.notes ? <span className="supported-notes">{partner.notes}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="supported-empty">No stores listed right now.</p>
        )}
      </section>

      <section className="section" id="why-pro">
        <h2>Why shoppers upgrade to Pro</h2>
        <p>
          Pro money-savers first: match what you like, cover more of the stores you shop, and spot
          $/mg value—not fluff.
        </p>
        <div className="why-grid">
          <article className="why-card">
            <h3>Match what you will pick</h3>
            <p>
              Taste-map match scores listings against terpene weights you set on your device. Free
              still gives hover tooltips, badges, compare, and PDP panels on supported menus.
            </p>
          </article>
          <article className="why-card">
            <h3>Across stores you shop</h3>
            <p>
              Pro extends chem badges across more supported dispensary menus—so insights travel with
              you, not just one site.
            </p>
          </article>
          <article className="why-card">
            <h3>$/mg and deal badges</h3>
            <p>
              See $/mg and deal flags on the page so value is obvious before you open another tab.
              A below-median mark shows only when the listed price and the category median are both
              on the menu. Filters, sort, and export are included when you want a record of the menu.
            </p>
          </article>
        </div>
      </section>

      <section className="section section-alt" id="roadmap" aria-labelledby="roadmap-heading">
        <h2 id="roadmap-heading">Roadmap</h2>
        <ul className="fomo-list">
          <li>
            <strong>Now:</strong> Listed cannabinoids and primary terpenes on supported menus, side-by-side
            chem comparison, similar picks on the same menu, close matches at your other supported
            stores, value math, an optional on-device taste profile, Pro picks across nearby
            supported menus from that profile and cached listings, and a once-a-day restock and deal digest
            for products you save.
          </li>
          <li>
            <strong>Next:</strong> A note when listed batch chemistry shifts, and how old a cached menu is.
          </li>
          <li>
            <strong>Later:</strong> Verified lab results from partners, and Ask Sage, a chat guide that
            explains listed chemistry in plain words.
          </li>
        </ul>
        <p className="fomo-always muted">
          Plans can change. We ship each piece when it&apos;s solid.
        </p>
      </section>

      <section className="section section-alt" id="whats-next" aria-labelledby="whats-next-heading">
        <h2 id="whats-next-heading">Coming soon</h2>
        <p>
          Listing and product-page labels now lead with listed chemistry. Next: $/mg compare
          across supported menus. No ship-date guarantees; we ship when each piece is solid.
        </p>
        <ul className="fomo-list">
          <li>
            <strong>$/mg multi-store compare</strong> — Side-by-side value across supported menus.
          </li>
        </ul>
        <p className="fomo-always muted">
          Always: chem-first browsing. Retailer-published data only—never medical or effects claims.
        </p>
      </section>

      <section className="section" id="pricing">
        <h2>Pro: coming soon</h2>
        <div className="price-card price-card-wide">
          <p>
            Pro is not available yet. Everything in the Free list below works today. Already have a
            license key? Activate it and your Pro tools stay on.
          </p>
          <div className="cta-row cta-row-light" style={{ marginTop: '1.25rem' }}>
            <a className="btn btn-outline" href="/account">
              I have a key — activate
            </a>
          </div>
          <details className="plan-details">
            <summary>What&apos;s included in Free vs Pro</summary>
            <div className="plan-columns">
              <div>
                <strong>Free</strong>
                <ul className="feature-list">
                  {FEATURE_GATES.freeLabels.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
              <div>
                <strong>Pro</strong>
                <ul className="feature-list">
                  {FEATURE_GATES.proLabels.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            </div>
          </details>
        </div>
      </section>

      <footer className="footer">
        CannabisSage · cannabissage.app · Retailer-published chemistry for shopping. Not medical
        advice. · <a href="/privacy">Privacy</a>
        {' · '}
        <a href="https://github.com/shaiss/CannabisSage">GitHub</a>
      </footer>
    </>
  );
}
