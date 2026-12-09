import { Component, type ErrorInfo, type ReactElement, type ReactNode } from 'react';
import { EmptyErrorState } from './EmptyErrorState';
import { SpacefoldButton } from './SpacefoldButton';

export interface SpacefoldErrorBoundaryProps {
  readonly children: ReactNode;
  readonly title?: string;
  readonly description?: string;
  readonly resetLabel?: string;
  readonly fullScreen?: boolean;
  readonly onReset?: () => void;
}

interface SpacefoldErrorBoundaryState {
  readonly hasError: boolean;
  readonly errorMessage: string | null;
}

export class SpacefoldErrorBoundary extends Component<
  SpacefoldErrorBoundaryProps,
  SpacefoldErrorBoundaryState
> {
  override state: SpacefoldErrorBoundaryState = {
    hasError: false,
    errorMessage: null,
  };

  static getDerivedStateFromError(error: unknown): SpacefoldErrorBoundaryState {
    const message = error instanceof Error ? error.message : String(error);
    return {
      hasError: true,
      errorMessage: message.trim().length > 0 ? message : null,
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[SpacefoldErrorBoundary]', error, info.componentStack);
  }

  private readonly handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: null });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const {
      title = '当前视图渲染异常',
      description,
      resetLabel = '重新加载视图',
      fullScreen = false,
    } = this.props;

    const resolvedDescription =
      description ??
      (this.state.errorMessage
        ? `视图发生未预期错误：${this.state.errorMessage}`
        : '视图发生未预期错误，可点击下方按钮尝试恢复。');

    const fallback: ReactElement = (
      <div
        role="alert"
        className={
          fullScreen
            ? 'flex h-screen w-screen flex-col items-center justify-center bg-sf-bg px-6 py-8 text-sf-text'
            : 'flex h-full w-full flex-col items-center justify-center bg-sf-surface px-6 py-8 text-sf-text'
        }
      >
        <EmptyErrorState
          kind="error"
          variant="bare"
          title={title}
          description={resolvedDescription}
          actions={
            <SpacefoldButton
              variant="primary"
              size="sm"
              icon="orbitalSync"
              onClick={this.handleReset}
            >
              {resetLabel}
            </SpacefoldButton>
          }
        />
      </div>
    );

    return fallback;
  }
}
