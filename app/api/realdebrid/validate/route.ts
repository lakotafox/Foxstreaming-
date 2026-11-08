/**
 * Real-Debrid API Key Validation Endpoint
 *
 * POST /api/realdebrid/validate
 * Body: { apiKey: string }
 *
 * Returns: { valid: boolean, username?: string, premium?: boolean, error?: string }
 */

import { NextRequest, NextResponse } from 'next/server';
import { validateRealDebridKey } from '@/lib/services/realdebrid-extractor';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { apiKey } = body;

    if (!apiKey || typeof apiKey !== 'string') {
      return NextResponse.json(
        { valid: false, error: 'API key is required' },
        { status: 400 }
      );
    }

    // Validate the key with Real-Debrid
    const result = await validateRealDebridKey(apiKey);

    return NextResponse.json(result);
  } catch (error) {
    console.error('[RealDebrid Validate] Error:', error);
    return NextResponse.json(
      { valid: false, error: 'Validation failed' },
      { status: 500 }
    );
  }
}
