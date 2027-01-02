import { redirect } from 'next/navigation';

export default function LegacyOrdersRedirectPage() {
  redirect('/tai-khoan?tab=orders');
}
