import { createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from 'react';
import { Dimensions, Keyboard, Platform, ScrollView, TextInput, View } from 'react-native';
import { actionListContent } from './Action';
import { inputOverlap, inputScrollTarget } from './input-viewport';

type Editor = RefObject<ComponentRef<typeof TextInput> | null>;
const EditorContext = createContext<((field: Editor, focused: boolean) => void) | undefined>(undefined);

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

  const fields = <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" onLayout={Platform.OS === 'android' ? update : undefined}
    onContentSizeChange={Platform.OS === 'android' ? update : undefined}
    style={overlap ? { marginBottom: overlap } : undefined} contentContainerStyle={actionListContent}>{children}</ScrollView>;
  return Platform.OS === 'android' ? <View ref={frame} collapsable={false} style={{ flex: 1 }} onLayout={update}
    onFocus={update} onBlur={update}>
    <EditorContext.Provider value={change}>{fields}</EditorContext.Provider>
  </View> : fields;
}
