import { useRef, useState } from 'react';
import { Check, Clock3, Eraser, Keyboard, X } from 'lucide-react';
import { ModalShell } from '../ui/ModalShell';

interface ShiftTimePickerLabels {
  open: string;
  clock: string;
  keyboard: string;
  hour: string;
  minute: string;
  clear: string;
  cancel: string;
  set: string;
  invalid: string;
}

interface ShiftTimePickerProps {
  id: string;
  label: string;
  value: string;
  disabled?: boolean;
  labels: ShiftTimePickerLabels;
  onChange: (value: string) => void;
}

type TimePart = 'hour' | 'minute';
type PickerMode = 'clock' | 'keyboard';

const parseTime = (value: string) => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? { hour: match[1], minute: match[2] } : { hour: '08', minute: '00' };
};

const pad = (value: number) => String(value).padStart(2, '0');

export const ShiftTimePicker = ({ id, label, value, disabled = false, labels, onChange }: ShiftTimePickerProps) => {
  const [isOpen, setIsOpen] = useState(false);
  const [mode, setMode] = useState<PickerMode>('clock');
  const [activePart, setActivePart] = useState<TimePart>('hour');
  const [draft, setDraft] = useState({ hour: '08', minute: '00' });
  const [hasError, setHasError] = useState(false);
  const hourInputRef = useRef<HTMLInputElement>(null);

  const openPicker = () => {
    setDraft(parseTime(value));
    setActivePart('hour');
    setMode('clock');
    setHasError(false);
    setIsOpen(true);
  };

  const closePicker = () => setIsOpen(false);

  const setClockValue = (part: TimePart, nextValue: number) => {
    setDraft((current) => ({ ...current, [part]: pad(nextValue) }));
    setHasError(false);
    if (part === 'hour') setActivePart('minute');
  };

  const values = activePart === 'hour'
    ? Array.from({ length: 24 }, (_, index) => index)
    : Array.from({ length: 12 }, (_, index) => index * 5);
  const selectedValue = Number(draft[activePart]);
  const clockPosition = (clockValue: number) => {
    const slot = activePart === 'hour' ? clockValue % 12 : clockValue / 5;
    const angle = (slot / 12) * Math.PI * 2 - Math.PI / 2;
    const radius = activePart === 'hour' && clockValue >= 12 ? 26 : 40;
    return { x: 50 + Math.cos(angle) * radius, y: 50 + Math.sin(angle) * radius };
  };
  const hand = clockPosition(selectedValue);

  const setTime = () => {
    const hours = Number(draft.hour);
    const minutes = Number(draft.minute);
    if (!/^\d{1,2}$/.test(draft.hour) || hours < 0 || hours > 23
      || !/^\d{1,2}$/.test(draft.minute) || minutes < 0 || minutes > 59) {
      setHasError(true);
      return;
    }
    onChange(`${pad(hours)}:${pad(minutes)}`);
    closePicker();
  };

  const switchToKeyboard = () => {
    setMode('keyboard');
    setActivePart('hour');
    window.requestAnimationFrame(() => hourInputRef.current?.focus());
  };

  const handleKeyboardChange = (part: TimePart, rawValue: string) => {
    const nextValue = rawValue.replace(/\D/g, '').slice(0, 2);
    setDraft((current) => ({ ...current, [part]: nextValue }));
    setActivePart(part);
    setHasError(false);
  };

  return (
    <>
      <button
        type="button"
        id={id}
        className="modal-input shift-time-picker__trigger"
        disabled={disabled}
        aria-label={`${labels.open}: ${label}, ${value || '--:--'}`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        data-testid={`${id}-trigger`}
        onClick={openPicker}
      >
        <span className="shift-time-picker__trigger-value">{value || '--:--'}</span>
        <Clock3 size={18} aria-hidden="true" />
      </button>

      <ModalShell
        isOpen={isOpen}
        onClose={closePicker}
        title={label}
        closeAriaLabel={labels.cancel}
        closeTestId={`${id}-picker-close`}
        maxWidth="360px"
        fitViewport
        hideHeader
        className="shift-time-picker__dialog"
        footer={(
          <div className="shift-time-picker__actions">
            <button
              type="button"
              className="shift-time-picker__action"
              aria-label={mode === 'clock' ? labels.keyboard : labels.clock}
              title={mode === 'clock' ? labels.keyboard : labels.clock}
              onClick={mode === 'clock' ? switchToKeyboard : () => { setMode('clock'); setHasError(false); }}
            >
              {mode === 'clock' ? <Keyboard size={20} aria-hidden="true" /> : <Clock3 size={20} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="shift-time-picker__action shift-time-picker__clear"
              aria-label={labels.clear}
              title={labels.clear}
              onClick={() => { onChange(''); closePicker(); }}
            >
              <Eraser size={20} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="shift-time-picker__action shift-time-picker__cancel"
              aria-label={labels.cancel}
              title={labels.cancel}
              onClick={closePicker}
            >
              <X size={20} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="shift-time-picker__action btn-gold shift-time-picker__set"
              aria-label={labels.set}
              title={labels.set}
              onClick={setTime}
            >
              <Check size={20} aria-hidden="true" />
            </button>
          </div>
        )}
      >
        <div className="shift-time-picker">
          {mode === 'clock' ? (
            <>
              <div className="shift-time-picker__display" aria-label={`${labels.hour} ${draft.hour}, ${labels.minute} ${draft.minute}`}>
                <button type="button" className={activePart === 'hour' ? 'is-active' : ''} aria-label={`${labels.hour} ${draft.hour}`} aria-pressed={activePart === 'hour'} onClick={() => setActivePart('hour')}>
                  {draft.hour}
                </button>
                <span aria-hidden="true">:</span>
                <button type="button" className={activePart === 'minute' ? 'is-active' : ''} aria-label={`${labels.minute} ${draft.minute}`} aria-pressed={activePart === 'minute'} onClick={() => setActivePart('minute')}>
                  {draft.minute}
                </button>
              </div>
              <div className="shift-time-picker__clock" role="group" aria-label={`${labels.clock}, ${activePart === 'hour' ? labels.hour : labels.minute}`}>
                <svg className="shift-time-picker__hand" viewBox="0 0 100 100" aria-hidden="true">
                  <line x1="50" y1="50" x2={hand.x} y2={hand.y} />
                  <circle cx={hand.x} cy={hand.y} r="2.7" />
                  <circle cx="50" cy="50" r="1.7" className="shift-time-picker__hub" />
                </svg>
                {values.map((clockValue) => {
                  const position = clockPosition(clockValue);
                  const selected = clockValue === selectedValue;
                  return (
                    <button
                      type="button"
                      key={clockValue}
                      className={`shift-time-picker__clock-value${selected ? ' is-active' : ''}`}
                      style={{ left: `${position.x}%`, top: `${position.y}%` }}
                      aria-label={`${activePart === 'hour' ? labels.hour : labels.minute} ${pad(clockValue)}`}
                      aria-pressed={selected}
                      onClick={() => setClockValue(activePart, clockValue)}
                    >
                      {pad(clockValue)}
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="shift-time-picker__keyboard" role="group" aria-label={labels.keyboard}>
              <div>
                <label htmlFor={`${id}-hour`}>{labels.hour}</label>
                <input
                  ref={hourInputRef}
                  id={`${id}-hour`}
                  type="text"
                  inputMode="numeric"
                  maxLength={2}
                  value={draft.hour}
                  aria-invalid={hasError && (Number(draft.hour) > 23 || !/^\d{1,2}$/.test(draft.hour))}
                  onChange={(event) => handleKeyboardChange('hour', event.target.value)}
                />
              </div>
              <span aria-hidden="true">:</span>
              <div>
                <label htmlFor={`${id}-minute`}>{labels.minute}</label>
                <input
                  id={`${id}-minute`}
                  type="text"
                  inputMode="numeric"
                  maxLength={2}
                  value={draft.minute}
                  aria-invalid={hasError && (Number(draft.minute) > 59 || !/^\d{1,2}$/.test(draft.minute))}
                  onChange={(event) => handleKeyboardChange('minute', event.target.value)}
                />
              </div>
            </div>
          )}
          {hasError && <p className="shift-time-picker__error" role="alert">{labels.invalid}</p>}
        </div>
      </ModalShell>
    </>
  );
};
