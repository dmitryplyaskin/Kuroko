import { Component, type ReactNode } from 'react';

export class ViewErrorBoundary extends Component<{
  children: ReactNode;
  fallback: ReactNode;
  onError?: (error: unknown) => void;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    this.props.onError?.(error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
