import { House } from 'lucide-react';
import { Link } from 'react-router';
import { buttonVariants } from '@/components/ui/button';

// A link, not a Button rendering one: Base UI would give the anchor
// role="button" and hide that it navigates.
export function GoHomeLink() {
  return (
    <Link to="/" className={buttonVariants({ variant: 'outline' })}>
      <House />
      Go home
    </Link>
  );
}
