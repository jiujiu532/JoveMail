import { PublicChrome } from '../components/layout/PublicChrome';
import { PricingPage } from './PricingPage';

export function PublicPricingPage({ signedIn }: { signedIn?: boolean }) {
  return (
    <PublicChrome signedIn={signedIn} active="pricing">
      <PricingPage variant="public" signedIn={Boolean(signedIn)} />
    </PublicChrome>
  );
}
