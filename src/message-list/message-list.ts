import { ChangeDetectionStrategy, Component, ElementRef, input, OnInit, output, signal } from '@angular/core';
import { kaomojiNonGothicRegex, Message } from '../../server/src/shared-types';
import { colorFromStyle, getLuminance, getTextBackground, notify, showInvisibles } from '../main';
import { debounce, htmlUnescape, isObject, isString } from '@tubular/util';
import { MessageEntry } from '../message-entry/message-entry';
import { HttpClient } from '@angular/common/http';
import { SafeHtmlPipe } from '../safe-html-pipe/safe-html-pipe';
import { scrollAdjustment } from '../app/app';

const matchEmojiish = /^[☀☁☎☝☺♈♉♊♋♌♍♎♏♐♑♒♓♠♣♥♦⚠⛎✂✅✈✌✳✴❌❤➿〽㊗㊙]/u;
// noinspection RegExpDuplicateAlternationBranch (Seems to be a false positive)
const matchDarkEmoji = /^♠️|♣️|➿|⚫️|⬛️|👣|◾️|◼️|🕶|🖤|🦾|️🦇|🌚|🌑|🎱|🕋/u;
const QUOTE_MARKER = '\u00A0◀︎ ';
const QUOTE_MARKER_PATTERN = /\u00A0[◀︎◁◂⏴] /;
const LAST_QUOTE_MARKER_PATTERN = /.*([ \xA0][◀︎◁◂⏴] )/;
const LEGACY_LAST_QUOTE_MARKER_PATTERN = /.*( < )/;
const QUOTE_NAME_PATTERN = /<u>([^>]+)<\/u>:/;

export interface DeleteEvent {
  chatIndex: number;
  msgId: number;
}

export interface EditEvent {
  bbCode: string;
  chatIndex: number;
  color: number;
  msgId: number;
  time: string;
}

@Component({
  selector: 'chat-message-list',
  imports: [SafeHtmlPipe],
  templateUrl: './message-list.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './message-list.scss'
})
export class MessageList implements OnInit {
  showInvisibles = showInvisibles;

  private lastSelectedText = '';

  protected alwaysChanging = signal(1);
  protected showScrollToBottom = signal(false);
  protected showScrollToTop = signal(false);
  protected toolHash = signal('');
  protected toolTimer: any;

  chatIndex = input<number>(0);
  closed = input<boolean>(false);
  darkMode = input.required<boolean>();
  dullMode = input.required<boolean>();
  dmId = input(0);
  dmName = input('');
  inChat = input.required<boolean>();
  isAdmin = input.required<boolean>();
  isAtBottom = input.required<boolean>();
  localTime = input.required<boolean>();
  messageEntry = input.required<MessageEntry>();
  messages = input.required<Message[]>();
  name = input.required<string>();
  tripCode = input.required<string>();

  connectionTrouble = output<string>();
  delete = output<DeleteEvent>();
  edit = output<EditEvent>();

  private scrollCheck = debounce(100, () => {
    const messages = this.elemRef?.nativeElement?.querySelector('.message-content');

    if (messages) {
      this.showScrollToBottom.set(this.isAtBottom() && messages.scrollTop < messages.scrollHeight - messages.clientHeight - 10);
      this.showScrollToTop.set(!this.isAtBottom() && messages.scrollTop > 10);
    }
  });

  constructor(private elemRef: ElementRef, private httpClient: HttpClient) {
    setInterval(() => this.alwaysChanging.set(1 + Math.random()), 500);
    document.addEventListener('mouseup', () => setTimeout(() => this.lastSelectedText = window.getSelection().toString()));
  }

  ngOnInit(): void {
    const messages = this.elemRef?.nativeElement?.querySelector('.message-content');

    if (messages) {
      messages.addEventListener('scroll', () => this.scrollCheck());
      window.addEventListener('focus', () => this.scrollCheck());
      setTimeout(this.scrollCheck, 100);
      new ResizeObserver(() => this.scrollCheck()).observe(messages);
    }
  }

  protected focusMessage(message: Message, state: boolean): void {
    if (state) {
      if (this.toolTimer) {
        clearTimeout(this.toolTimer);
        this.toolTimer = undefined;
      }

      this.toolHash.set(message.hash);
    }
    else if (this.toolHash() === message.hash)
      this.toolTimer = setTimeout(() => this.toolHash.set(''), 2000);
  }

  private breakOutEmoji(s: string, emojiType?: string): string {
    let text = '';
    let type: string;
    let index = 0;
    let chars = [...s];
    const result: { text: string; type: string }[] = [];
    const addText = (t: string, theType: string) => {
      if (text && type !== theType) {
        result.push({ text, type });
        text = t;
      }
      else
        text += t;

      type = theType;
    };

    for (let i = 0; i < chars.length; ++i) {
      let ch = chars[i];
      const cp = ch.codePointAt(0);
      const s2 = s.codePointAt(index + 2);

      if (s.codePointAt(index + 1) === 0xFE0F && (0x20D0 <= s2 && s2 <= 0x20EF)) {
        ch = ch + s.substring(index + 1, index + 3);
        addText(ch, emojiType || 'big-emoji');
        i += 2;
      }
      else if (s.codePointAt(index + 1) === 0xFE0F) {
        ch = ch + s.charAt(index + 1);
        addText(ch, emojiType || (matchDarkEmoji.test(ch) ? 'big-dark-emoji' : 'big-emoji'));
        i += 1;
      }
      else if (cp === 0x200D)
        addText(ch, type);
      else if (matchDarkEmoji.test(ch))
        addText(ch, emojiType || 'big-dark-emoji');
      else if ((0x1F000 <= cp && cp <= 0x1FAFF) || matchEmojiish.test(ch))
        addText(ch, emojiType || 'big-emoji');
      else
        addText(ch, '');

      index += ch.length;
    }

    if (text)
      result.push({ text, type });

    text = '';

    for (const tt of result) {
      if (tt.type)
        text += `<span class="${tt.type}">${tt.text}</span>`;
      else
        text += showInvisibles(tt.text);
    }

    return text;
  }

  protected adjustMarkup(text: string, currentColor: string): string {
    let start = '';
    let qm = '';
    let end = text;
    const match = text.match(QUOTE_MARKER_PATTERN);

    if (match) {
      start = text.substring(0, match.index);
      qm = QUOTE_MARKER;

      const nameMatch = start.match(QUOTE_NAME_PATTERN);
      let startIsWrapped = false;

      if (nameMatch) {
        const mostRecentMessage = this.messages().findLast(msg => msg.name === nameMatch[1] && msg.style?.length > 2);
        const bgColor = this.getBackground(mostRecentMessage);
        const qlass = (bgColor.charAt(1) > '8') ? 'local-light' : 'local-dark';
        const color = this.getColor(mostRecentMessage);

        if (color && color !== currentColor) {
          start = `<span class="${qlass}" style="background-color: ${bgColor}; color: ${color}; padding: 1px 2px">${start}</span>`;
          startIsWrapped = true;
        }
      }

      if (!startIsWrapped) {
        let bg = this.getBackground(currentColor);
        let qlass = 'local-light';

        bg = bg === '#333' ? '#444' : (bg === '#CCC' ? '#BBB' : bg);
        qlass = (bg.charAt(1) > '8') ? qlass : 'local-dark';
        start = `<span class="${qlass}" style="background-color: ${bg}; padding: 1px 2px">${start}</span>`;
      }

      end = text.substring(match.index + match[0].length);
    }

    start = this.breakOutEmoji(start, 'straight-emoji');
    end = this.breakOutEmoji(end);
    text = start + qm + end;

    const parts = text.split(kaomojiNonGothicRegex);
    let text2 = '';

    for (let i = 0; i < parts.length; ++i) {
      const part = parts[i];

      text2 += part ? (i % 2 === 0 ? part : `<span class="nobr">${part}</span>`) : '';
    }

    return text2.replace(/>\(\*＾＾\*\)</g, '>(<mark>*</mark>＾＾<mark>*</mark>)<')
      .replace(/\uFE68/g, '\\\u200D');
  }

  protected formatTime(time: number, forceIso = false): string {
    if (!time)
      return '';
    else if (this.localTime() && !forceIso)
      return new Date(time * 1000).toLocaleString();
    else
      return new Date(time * 1000).toISOString().substring(0, 19).replace('T', ' ');
  }

  protected formatMessageTime(time: number | Message): string {
    let message: Message;

    if (isObject(time)) {
      message = time;
      time = time.time;
    }

    let formatted = this.formatTime(time);

    if (message && message.style?.length > 2)
      formatted += (message.editCount ? '✏️' : '') + (message.flagged ? '°' : '');

    return formatted;
  }

  protected getBackground(message: Message | string): string {
    if (document.body.classList.contains('theme-li1999'))
      return 'transparent';
    else if (isString(message))
      return getTextBackground(message, this.darkMode());
    else
      return getTextBackground(this.getColor(message), this.darkMode());
  }

  protected getColor(message: Message): string {
    let color = colorFromStyle(message?.style);

    if (this.darkMode() && (color === '#000' || color === '#000000' || color === 'black'))
      color = '#DDD';

    return color;
  }

  protected isFocused(message: Message): boolean {
    return this.inChat() && this.toolHash() === message.hash;
  }

  protected isLight(message: Message): boolean {
    return document.body.classList.contains('theme-li1999') || getLuminance(this.getBackground(message)) > 127;
  }

  protected quoteMessage(message: Message, evt: MouseEvent): void {
    let quote = htmlUnescape(message.html.replace(/<.+?>/g, '')).replace(/\s+/g, ' ');

    if (this.lastSelectedText && quote.includes(this.lastSelectedText.replace(/◀︎/g, '◁').replace(/\xA0/g, ' ')))
      quote = this.lastSelectedText;
    else if (!evt.shiftKey) {
      let $ = quote.match(LAST_QUOTE_MARKER_PATTERN) || quote.match(LEGACY_LAST_QUOTE_MARKER_PATTERN);

      if ($)
        quote = quote.substring($[0].length);
    }

    this.messageEntry().insertQuote(message.name, quote.trim());
  }

  protected editMessage(message: Message): void {
    this.httpClient.get<any>('/api/can-edit',
      { params: { name: this.name(), tripCode: this.tripCode(), msgId: message.msgId } }).subscribe({
      next: (response): void => {
        this.edit.emit({ bbCode: response.bbCode, color: response.color, chatIndex: this.chatIndex(),
                         msgId: message.msgId, time: this.formatMessageTime(message.time) });
      },
      error: (error): void => {
        if (error.status === 400 && error.error?.error)
          notify('error', error.error.error);
        else
          this.connectionTrouble.emit(error.message || error.toString());
      }
    });
  }

  protected deleteMessage(message: Message): void {
    this.delete.emit({ chatIndex: this.chatIndex(), msgId: message.msgId });
  }

  protected scrollToBottom() {
    const messages = document.querySelector('chat-message-list .message-content');

    if (messages)
      messages.scrollTop = messages.scrollHeight;
  }

  protected scrollToTop() {
    const messages = document.querySelector('chat-message-list .message-content');

    if (messages)
      messages.scrollTop = 0;
  }

  protected getImages(html: string): string[] {
    const pos = html.indexOf(' &lt; ');

    if (pos > 0)
      html = html.substring(pos);
    else {
      const match = html.match(QUOTE_MARKER_PATTERN);

      if (match)
        html = html.substring(match.index + match[0].length);
    }

    return html.split(/\bhref="(http(s?):\/\/[^>]+?\.(avif|gif|jpeg|jpg|png|svg|webp))"/g).filter((_s, i) => (i - 1) % 4 === 0);
  }

  protected hasImages(html: string): boolean {
    return this.getImages(html).length > 0;
  }

  protected getTimeDetails(message: Message): string {
    let deets = message.origTime === message.time ? '' : this.formatTime(message.origTime);

    if (message.wt != null)
      deets += '~' + this.formatTime(message.wt, true);

    return deets;
  }

  protected thumbnailFailed(event: Event): void {
    const img = event.target as HTMLImageElement;

    img.classList.add('failed');
  }

  protected thumbnailLoaded(event: Event): void {
    const img = event.target as HTMLImageElement;
    const ratio = img.naturalWidth / img.naturalHeight;
    let height: number;

    img.classList.remove('failed');

    if (ratio > 1.777778) {
      const width = Math.max(Math.min(img.naturalWidth, 320), 20);

      img.style.width = `${width}px`;
      height = width / ratio;
      img.style.height = `${height}px`;
    }
    else {
      height = Math.max(Math.min(img.naturalHeight, 180), 20);
      img.style.width = `${height * ratio}px`;
      img.style.height = `${height}px`;
    }

    this.scrollCheck();
    scrollAdjustment(height);
  }

  protected thumbnailReload(event: Event): void {
    const img = event.target as HTMLImageElement;

    if (img.classList.contains('failed')) {
      const url = new URL(img.src);

      url.searchParams.set('retry', String(Date.now()));
      img.src = url.toString();
      event.preventDefault();
    }
  }
}
