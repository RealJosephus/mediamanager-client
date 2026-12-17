declare module 'foliate-js/epub.js' {
  export class EPUB {
    constructor(loader: {
      loadText(name: string): Promise<string | null>;
      loadBlob(name: string): Promise<Blob | null>;
      getSize(name: string): number;
      sha1?(data: Uint8Array): Promise<Uint8Array>;
    });
    init(): Promise<EPUB>;
    destroy(): void;
    transformTarget: EventTarget;
    dir?: string;
    sections: readonly { id?: string; linear?: string }[];
    toc?: readonly { label: string; href: string; subitems?: EPUB['toc'] }[];
  }
}

declare module 'foliate-js/view.js' {
  import type { EPUB } from 'foliate-js/epub.js';
  export class View extends HTMLElement {
    readonly lastLocation?: { tocItem?: { href?: string } | null; section?: { current: number } } | null;
    readonly renderer: HTMLElement & { page?: number; pages?: number; atStart?: boolean; atEnd?: boolean; getContents(): { doc?: Document }[] };
    getSectionFractions(): number[];
    open(book: EPUB): Promise<void>;
    init(options: { lastLocation?: string; showTextStart?: boolean }): Promise<void>;
    goTo(target: number | string): Promise<unknown>;
    goToFraction(fraction: number): Promise<void>;
    next(): Promise<void>;
    prev(): Promise<void>;
    close(): void;
  }
}
