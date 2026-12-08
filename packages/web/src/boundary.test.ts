import { expect, test } from "bun:test";
import { Boundary, type BoundaryProps } from "./boundary.tsx";

function boundary(props: Partial<BoundaryProps> = {}): Boundary {
  const fallback = (error: unknown) => `failed: ${String(error)}`;
  return new Boundary({ fallback, children: "the page", ...props });
}

test("draws its children until they throw, then the fallback", () => {
  const b = boundary();
  expect(b.render()).toBe("the page");
  b.state = Boundary.getDerivedStateFromError(new Error("deep quote"));
  expect(b.render()).toBe("failed: Error: deep quote");
});

test("a thrown undefined still counts as a failure", () => {
  const b = boundary();
  b.state = Boundary.getDerivedStateFromError(undefined);
  expect(b.render()).toBe("failed: undefined");
});

test("tries the children again when `reset` changes, not before", () => {
  const b = boundary({ reset: "body 1" });
  const cleared: unknown[] = [];
  b.setState = (state) => cleared.push(state);
  b.state = Boundary.getDerivedStateFromError("boom");
  b.componentDidUpdate({ ...b.props });
  expect(cleared).toEqual([]);
  b.props = { ...b.props, reset: "body 2" };
  b.componentDidUpdate({ ...b.props, reset: "body 1" });
  expect(cleared).toEqual([{ failed: null }]);
});
