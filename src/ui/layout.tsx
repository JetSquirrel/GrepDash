import { View, windowSize, type JSX } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";

export const phoneLayout = () => windowSize().width < 640;
export const compactWorkspace = () => windowSize().width < 800;

/** Side-by-side workspaces become vertically arranged or single-pane on compact screens. */
export function WorkspaceSplit(props: {
  side: JSX.Element;
  main: JSX.Element;
  size: number;
  minSide: number;
  minMain: number;
  maxSide?: number;
  compactSide?: boolean;
  compactMain?: boolean;
  compactSideHeight?: number;
  sideVisible?: boolean;
  sideAfter?: boolean;
}) {
  const side = () => <ResizablePanel size={props.size} minSize={props.minSide} maxSize={props.maxSide} fixed visible={props.sideVisible}>{props.side}</ResizablePanel>;
  return compactWorkspace() ? (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      {props.compactSide === false ? null : (
        <View class="border-b border-border" style={{ flex: props.compactMain === false ? 1 : undefined, height: props.compactMain === false ? undefined : props.compactSideHeight ?? 174, minHeight: 0 }}>
          {props.side}
        </View>
      )}
      {props.compactMain === false ? null : <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{props.main}</View>}
    </View>
  ) : (
    <ResizablePanelGroup axis="horizontal" style={{ flex: 1, minWidth: 0, minHeight: 0 }} handleClass="bg-border w-px hover:bg-primary">
      {props.sideAfter ? null : side()}
      <ResizablePanel minSize={props.minMain}>{props.main}</ResizablePanel>
      {props.sideAfter ? side() : null}
    </ResizablePanelGroup>
  );
}
