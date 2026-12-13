import { useRef, type ComponentPropsWithoutRef } from 'react';
import { BackToTopButton } from '../shared/BackToTopButton';

type AppInsetProps = ComponentPropsWithoutRef<'main'> & {
  contentClassName?: string;
};

function classNames(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(' ');
}

export function AppInset({ children, className, contentClassName, ...props }: AppInsetProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);

  return (
    <main className={classNames('app-inset', className)} {...props}>
      <div ref={contentRef} className={classNames('app-inset-content px-4 py-4 sm:px-6', contentClassName)}>
        {children}
      </div>
      <BackToTopButton targetRef={contentRef} />
    </main>
  );
}
