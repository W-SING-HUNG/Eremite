export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
}

export function HEAD() {
  return new Response(null, { headers: { 'Cache-Control': 'no-store' } });
}

const disabled = () => Response.json({ code: 'capability_disabled' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
export { disabled as POST, disabled as PUT, disabled as PATCH, disabled as DELETE, disabled as OPTIONS };
