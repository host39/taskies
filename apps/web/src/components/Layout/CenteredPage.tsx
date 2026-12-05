import type { FC, ReactNode } from "react";

type CenteredPageProps = {
  children: ReactNode;
  innerClassName?: string;
};

export const CenteredPage: FC<CenteredPageProps> = ({ children, innerClassName }) => {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-canvas px-5 pt-[var(--safe-top)] pb-[var(--safe-bottom)]">
      <div className={`w-full max-w-md text-center ${innerClassName ?? ""}`}>{children}</div>
    </div>
  );
};
