import { ErrorView } from "@web/components/Error/ErrorView";
import { log } from "@web/logging";
import type { ErrorInfo, ReactNode } from "react";
import React from "react";

interface Props {
  children: ReactNode;
  part?: "task" | "settings";
}

interface State {
  hasError: boolean;
}

export class ErrorBoundary extends React.Component<Props, State> {
  override state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    if (this.props.part) {
      log("warn", "web.error-boundary.part", { part: this.props.part });
      return;
    }
    log("error", "web.error-boundary.caught", {
      reason: error.message,
      componentStack: info.componentStack,
    });
  }

  retry = (): void => {
    this.setState({ hasError: false });
  };

  override render(): ReactNode {
    if (this.state.hasError) {
      const { part } = this.props;
      if (!part) return <ErrorView onRetry={this.retry} />;
      const Tag = part === "task" ? "li" : "div";
      return (
        <Tag className="flex items-center gap-2 py-2 text-sm text-muted">
          <span role="alert">
            {part === "task" ? "This task couldn’t open." : "These settings couldn’t open."}
          </span>
          <button type="button" className="underline" onClick={this.retry}>
            Try Again
          </button>
        </Tag>
      );
    }
    return this.props.children;
  }
}
