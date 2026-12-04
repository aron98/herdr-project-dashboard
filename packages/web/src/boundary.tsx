/**
 * An error boundary: when drawing its children throws, it draws `fallback`
 * instead, so one bad part (a body that fails to draw, a page with a bug)
 * doesn't blank the whole board. It tries its children again when `reset`
 * changes, so moving to another page or another body clears the error.
 */
import { Component, type ComponentChildren } from "preact";

export interface BoundaryProps {
  children?: ComponentChildren;
  /** What to draw instead of the children once they threw. */
  fallback: (error: unknown) => ComponentChildren;
  /** When this changes, the children are drawn again. */
  reset?: unknown;
}

interface BoundaryState {
  /** The error the children threw, wrapped so a thrown `undefined` still counts. */
  failed: { error: unknown } | null;
}

export class Boundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failed: null };

  static override getDerivedStateFromError(error: unknown): BoundaryState {
    return { failed: { error } };
  }

  override componentDidCatch(error: unknown): void {
    console.error("The board failed to draw part of the page:", error);
  }

  override componentDidUpdate(previous: BoundaryProps): void {
    if (this.state.failed !== null && previous.reset !== this.props.reset) {
      this.setState({ failed: null });
    }
  }

  override render(): ComponentChildren {
    const failed = this.state.failed;
    return failed === null ? this.props.children : this.props.fallback(failed.error);
  }
}
