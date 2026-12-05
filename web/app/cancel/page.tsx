import Link from 'next/link';

export default function CancelPage() {
  return (
    <main className="panel">
      <h1>Nothing was charged</h1>
      <p className="muted">Pro is coming soon and is not available to purchase yet.</p>
      <p style={{ marginTop: '1rem' }}>
        <Link href="/">Back to CannabisSage</Link>
      </p>
    </main>
  );
}
