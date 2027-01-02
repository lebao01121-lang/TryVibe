import { redirect } from 'next/navigation';

interface LegacyResetPasswordPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function LegacyResetPasswordPage({
  searchParams,
}: LegacyResetPasswordPageProps) {
  const resolved = await searchParams;
  const params = new URLSearchParams();
  for (const key of ['email', 'code', 'token'] as const) {
    const value = resolved[key];
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === 'string' && first.trim().length > 0) {
      params.set(key, first.trim());
    }
  }
  const query = params.toString();
  redirect(query ? `/quen-mat-khau?${query}` : '/quen-mat-khau');
}
