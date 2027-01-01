import { createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from 'react';
import { Dimensions, Keyboard, Platform, ScrollView, TextInput, View } from 'react-native';
import { actionListContent } from './Action';
import { inputOverlap, inputScrollTarget, reviewScrollTarget } from './input-viewport';

type Editor = RefObject<ComponentRef<typeof TextInput> | null>;
const EditorContext = createContext<((field: Editor, focused: boolean) => void) | undefined>(undefined);
const ReviewContext = createContext<{ scroll: RefObject<ComponentRef<typeof ScrollView> | null>; height: number } | null>(null);

export function useFormReview(focused: boolean, dialog: boolean) {
  const container = useContext(ReviewContext);
  const row = useRef<ComponentRef<typeof View>>(null);
  const scroll = dialog ? null : container?.scroll;
  const height = dialog ? 0 : container?.height ?? 0;
  useEffect(() => {
    if (!focused || !scroll || !height) return;
    let active = true;
    const frame = requestAnimationFrame(() => {
      const content = scroll.current?.getInnerViewRef();
      if (!content) return;
      row.current?.measureLayout(content, (_x, top, _width, size) => {
        if (active && size > 0) scroll.current?.scrollTo({ y: reviewScrollTarget(top, size, height), animated: false });
      });
    });
    return () => { active = false; cancelAnimationFrame(frame); };
  }, [focused, scroll, height]);
  return { row: scroll ? row : null, height };
}

export function useFormInputFocus() {
  const change = useContext(EditorContext);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => () => change?.(input, false), [change]);
  return { input, onFocus: () => change?.(input, true), onBlur: () => change?.(input, false) };
}

export function FormScroll({ children }: { children: ReactNode }) {
  const frame = useRef<ComponentRef<typeof View>>(null);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [overlap, setOverlap] = useState(0);
  const [height, setHeight] = useState(0);
  const generation = useRef(0);
  const editor = useRef<Editor | null>(null);

  const update = useCallback(() => {
    const current = ++generation.current;
    const active = () => editor.current?.current ?? TextInput.State.currentlyFocusedInput();
    frame.current?.measureInWindow((_, y, __, height) => {
      if (!frame.current || current !== generation.current || height <= 0) return;
      const field = active();
      const inset = inputOverlap(Dimensions.get('screen').height, y, height, !!field, Keyboard.metrics());
      setOverlap(inset);
      if (!field) return;
      // Android Next often transfers focus with the IME already open.
      // Measure against the content, independent of any native auto-scroll.
      requestAnimationFrame(() => {
        const content = scroll.current?.getInnerViewRef();
        if (!content || current !== generation.current) return;
        field.measureLayout(content, (_x, top, _width, fieldHeight) => {
          if (current !== generation.current || field !== active()) return;
          scroll.current?.scrollTo({ y: inputScrollTarget(top, fieldHeight, height - inset), animated: false });
        });
      });
    });
  }, []);

  const change = useCallback((field: Editor, focused: boolean) => {
    // Keep ownership through Android's Next transition. The previous field
    // can blur or unmount after the next field has received native focus.
    if (!focused && field !== editor.current) return;
    editor.current = focused ? field : null;
    update();
  }, [update]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const show = Keyboard.addListener('keyboardDidShow', update);
    // Next can hide the old editor's keyboard after the new input has focus.
    // A floating keyboard may then reappear without another inset event.
    // Re-measure the current editor on both transitions and release space on blur.
    const hide = Keyboard.addListener('keyboardDidHide', update);
    return () => { ++generation.current; show.remove(); hide.remove(); };
  }, [update]);

  // The first edit can add a review panel outside the scroll view. A margin
  // calculated before that layout would briefly collapse the viewport and
  // cause Android to evict the focused editor mid-keystroke.
  const contentStyle = overlap ? { ...actionListContent, paddingBottom: actionListContent.padding + overlap } : actionListContent;
  const fields = <ScrollView ref={scroll} keyboardShouldPersistTaps="handled"
    onLayout={Platform.OS === 'android' ? event => { setHeight(event.nativeEvent.layout.height); update(); } : undefined}
    onContentSizeChange={Platform.OS === 'android' ? update : undefined}
    contentContainerStyle={contentStyle}>{children}</ScrollView>;
  return Platform.OS === 'android' ? <View ref={frame} collapsable={false} style={{ flex: 1 }} onLayout={update}
    onFocus={update} onBlur={update}>
    <EditorContext.Provider value={change}>
      <ReviewContext.Provider value={{ scroll, height }}>{fields}</ReviewContext.Provider>
    </EditorContext.Provider>
  </View> : fields;
}
