import { NextResponse, type NextRequest } from 'next/server';
import { isLocalRequest } from '@/platform/http/local-request';

export function proxy(request: NextRequest) {
  if (!isLocalRequest(request.headers, !['GET', 'HEAD', 'OPTIONS'].includes(request.method))) {
    return NextResponse.json({ code: 'invalid_origin' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.next();
}

// Proxy clones bodies (10 MiB default). Binary upload handlers enforce the
// identical guard themselves BEFORE accessing request.body; keep streaming.
export const config = { matcher: ['/((?!uploads/files(?:/|$)).*)'] };
