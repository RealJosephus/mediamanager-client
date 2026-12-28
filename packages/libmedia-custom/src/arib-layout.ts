import {
  ARIBB24BitmapParsedToken, ARIBB24Parser, ARIBB24ParserOption,
  type ARIBB24ParsedToken, type ARIBB24ParserState, type CaptionAssociationInformation,
} from 'aribb24.js/broadcast';

type Point = [number, number];
type Control = Parameters<ARIBB24Parser['parseToken']>[0];
export type Mark = Exclude<ARIBB24ParsedToken, { tag: 'ClearScreen' }>;
export interface AribScreen {
  plane: Point; info: CaptionAssociationInformation; marks: Mark[]; vertical: boolean;
}

const options = ARIBB24ParserOption.from({ magnification: 1 });
function writing(state: ARIBB24ParserState, format: number, profileC: boolean, latin: boolean) {
  const size: Point = profileC ? [320, 180] : format === 5 || format === 6 ? [1920, 1080]
    : format === 9 || format === 10 ? [720, 480] : format === 11 || format === 12 ? [1280, 720] : [960, 540];
  state.plane = size;
  state.area = [...size];
  state.margin = [0, 0];
  state.position = null;
  state.fontsize = profileC ? [18, 18] : [36, 36];
  state.hspace = profileC || latin ? 2 : format === 8 ? 12 : format === 10 ? 8 : 4;
  state.vspace = profileC ? 6 : latin || format === 9 ? 16 : 24;
  return !profileC && [6, 8, 10, 12].includes(format);
}

function shifted(marks: Mark[], state: ARIBB24ParserState, vertical: boolean): Mark[] {
  const [left, top] = state.margin, [width, height] = state.area;
  const [dx, dy] = ARIBB24Parser.box(state);
  const output: Mark[] = [];
  for (const mark of marks) {
    if (mark.tag === 'Bitmap') { output.push(mark); continue; }
    const [x, y] = mark.state.position;
    if (x < left || y < top || x >= left + width || y >= top + height) { output.push(mark); continue; }
    const position: Point = vertical ? [x + dx, y] : [x, y - dy];
    if (position[0] < left + width && position[1] >= top) output.push({ ...mark, state: { ...mark.state, position } });
  }
  return output;
}

const character = (token: Control) => token.tag === 'DRCS' || token.tag === 'Space'
  || token.tag === 'Character' && !token.non_spacing;

/** Cursor control is in cells except ACPS and the absolute bitmap origin.
 * Hold state across partial updates, including writes that only move the pen. */
export class AribLayout {
  private initial: ARIBB24ParserState;
  private profileC: boolean;
  private vertical: boolean;
  private rollup: boolean;
  private state: ARIBB24ParserState;
  private info: CaptionAssociationInformation;

  constructor(initial: ARIBB24ParserState, profileC: boolean, format: number, rollup: boolean, info: CaptionAssociationInformation) {
    this.initial = structuredClone(initial);
    this.vertical = writing(this.initial, format, profileC, info.association === 'SBTVD');
    this.state = structuredClone(this.initial);
    this.info = info;
    this.profileC = profileC;
    this.rollup = rollup;
  }

  update(controls: Control[], start: number, previous: AribScreen | undefined, emit: (time: number, screen?: AribScreen) => void) {
    let marks = previous?.marks.slice() ?? [];
    let parser = new ARIBB24Parser({ ...this.state, elapsed_time: 0 }, options);
    let time = start, changed = false, repeat = 1, allowance = 8192;
    const commit = () => {
      if (!changed) return;
      const plane = marks.at(-1)?.state.plane;
      emit(time, plane && { plane, marks: marks.slice(), info: this.info, vertical: this.vertical });
      changed = false;
    };
    const position = (x: number, y: number) => parser.parseToken({ tag: 'ActiveCoordinatePositionSet', x, y });
    const advance = (state: ARIBB24ParserState, columns: number, lines: number, newline = false) => {
      const [dx, dy] = ARIBB24Parser.box(state);
      const [left, top] = state.margin, [w, h] = state.area;
      if (!(dx > 0 && dy > 0 && w > 0 && h > 0)) throw Error('Invalid B24 writing area');
      const [x, y] = state.position ?? [this.vertical ? left + w - dx : left, top + dy - 1];
      const width = Math.max(1, Math.floor((this.vertical ? h : w) / (this.vertical ? dy : dx)));
      const height = Math.max(1, Math.floor((this.vertical ? w : h) / (this.vertical ? dx : dy)));
      let col = newline ? 0 : Math.floor(this.vertical ? (y + 1 - top) / dy - 1 : (x - left) / dx) + columns;
      let row = Math.floor(this.vertical ? (left + w - x) / dx - 1 : (y + 1 - top) / dy - 1) + lines;
      row += Math.floor(col / width);
      col = (col % width + width) % width;
      if (row >= height && this.rollup) {
        marks = shifted(marks, state, this.vertical);
        row = height - 1;
        changed = true;
      }
      row = (row % height + height) % height;
      position(this.vertical ? left + w - dx * (row + 1) : left + dx * col,
        top + dy * ((this.vertical ? col : row) + 1) - 1);
    };
    for (const control of controls) {
      const state = parser.currentState();
      if (control.tag === 'SetWritingFormat') {
        this.vertical = writing(state, control.format, this.profileC, this.info.association === 'SBTVD');
        parser = new ARIBB24Parser(state, options);
        continue;
      }
      if (control.tag === 'RepeatCharacter') { repeat = control.repeat; continue; }
      if (this.vertical || this.rollup) {
        switch (control.tag) {
          case 'ActivePositionSet': {
            if (!this.vertical) break;
            const [dx, dy] = ARIBB24Parser.box(state);
            position(state.margin[0] + state.area[0] - (control.y + 1) * dx, state.margin[1] + (control.x + 1) * dy - 1);
            continue;
          }
          case 'ActivePositionReturn': advance(state, 0, 1, true); continue;
          case 'ActivePositionDown': advance(state, 0, 1); continue;
          case 'ActivePositionUp': advance(state, 0, -1); continue;
          case 'ActivePositionForward': advance(state, 1, 0); continue;
          case 'ActivePositionBackward': advance(state, -1, 0); continue;
          case 'ParameterizedActivePositionForward': advance(state, control.x, 0); continue;
        }
      }
      const printable = character(control);
      let count = printable ? repeat : 1;
      if (printable) repeat = 1;
      if (!count) {
        const axis = this.vertical ? 1 : 0;
        const remaining = state.area[axis] - (state.position ? state.position[axis] - state.margin[axis] : 0);
        count = Math.max(1, Math.floor(remaining / ARIBB24Parser.box(state)[axis]));
      }
      if (!Number.isSafeInteger(count) || count > allowance) throw Error('B24 character expansion is too large');
      allowance -= count;
      for (let i = 0; i < count; i++) {
        const before = i === 0 ? state : parser.currentState();
        if (this.vertical && !before.position && printable) advance(before, 0, 0);
        // The text parser does not emit bitmap units. Their explicit screen
        // origin is independent of the text cursor, including in vertical mode.
        const output = control.tag === 'Bitmap' ? [ARIBB24BitmapParsedToken.from(control, before, options)]
          : parser.parseToken(control);
        for (const mark of output) {
          const at = start + Math.round(mark.state.elapsed_time * 1000);
          if (at !== time) { commit(); time = at; }
          changed = true;
          if (mark.tag === 'ClearScreen') {
            marks = [];
            continue;
          }
          if (marks.length && marks.at(-1)!.state.plane.some((v, n) => mark.state.plane[n] !== v)) marks = [];
          if (mark.tag !== 'Bitmap' && (mark.tag !== 'Character' || !mark.non_spacing)) {
            const [x, y] = mark.state.position;
            const [w, h] = ARIBB24Parser.box(mark.state);
            if (!(w > 0 && h > 0 && w <= 1920 && h <= 1080)) throw Error('Invalid B24 character size');
            // Discard overwritten glyphs without dropping partial overlaps.
            marks = marks.filter(prior => {
              if (prior.tag === 'Bitmap') return true;
              const [px, py] = prior.state.position;
              if (px < x || py > y || px >= x + w || py <= y - h) return true;
              const [pw, ph] = ARIBB24Parser.box(prior.state);
              return px + pw > x + w || py - ph < y - h;
            });
          }
          if (marks.length >= 4096) throw Error('Too many B24 marks');
          marks.push(mark);
        }
        if (printable && (this.vertical || this.rollup)) advance(before, 1, 0);
      }
    }
    commit();
    this.state = parser.currentState();
  }
}
