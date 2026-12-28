import { createFileRoute } from '@tanstack/react-router';
import { AuthRouteView } from './login';

export const Route = createFileRoute('/register')({
  component: RegisterRouteComponent,
});

function RegisterRouteComponent() {
  return <AuthRouteView mode="register" />;
}
