"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./icon";
import { OptionsLoadingContent } from "./options-loading-content";
import { formatOptionsExpiry } from "./options-model";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const monthName = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const dayName = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const utcDay = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

export function OptionsExpiryCalendar({ expiries, value, disabled, loading = false, onChange }: {
  expiries: readonly number[];
  value: number;
  disabled?: boolean;
  loading?: boolean;
  onChange: (expiry: number) => void;
}) {
  const id = useId();
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const calendar = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState("");
  const [timeDay, setTimeDay] = useState("");
  const byDay = new Map<string, number[]>();
  for (const expiry of expiries) {
    const day = utcDay(expiry);
    const sameDay = byDay.get(day);
    if (sameDay) sameDay.push(expiry);
    else byDay.set(day, [expiry]);
  }
  const months = [...new Set([...byDay.keys()].map(day => day.slice(0, 7)))].sort();
  const selectedDay = value ? utcDay(value) : "";
  const selectedLabel = value ? shortDate.format(value * 1000) : "Select date";
  const selectedTime = (byDay.get(selectedDay)?.length ?? 0) > 1 ? " " + formatOptionsExpiry(value).slice(11) : "";
  const selectedMonth = selectedDay.slice(0, 7);
  const monthIndex = Math.max(0, months.indexOf(months.includes(month) ? month : selectedMonth));
  const available = loading || months.length > 0;
  const visible = open && !disabled && available;
  const monthKey = months[monthIndex];
  const first = monthKey ? new Date(monthKey + "-01T00:00:00Z") : undefined;
  const dayCount = first ? new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate() : 0;
  const firstColumn = first ? (first.getUTCDay() + 6) % 7 + 1 : 1;
  const timeChoices = byDay.get(timeDay);

  useEffect(() => {
    if (visible) calendar.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [visible, monthKey, timeDay]);

  useEffect(() => {
    if (!visible) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Element && !control.current?.contains(event.target) &&
        !event.target.closest(".theme-toggle")) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [visible]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  function select(expiry: number) {
    onChange(expiry);
    close();
  }

  return <div ref={control} className="testnet-expiry-control" onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) &&
      !event.relatedTarget.closest(".theme-toggle")) setOpen(false);
  }} onKeyDown={event => {
    if (event.key !== "Escape" || !visible) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    <button ref={trigger} className="options-pair-trigger options-pair-trigger--segmented" type="button"
      aria-expanded={visible} aria-controls={available ? id : undefined} aria-describedby={value ? id + "-selected" : undefined}
      aria-label={loading ? "Select date" : undefined} disabled={disabled || !available} onClick={() => {
        if (visible) close();
        else {
          setMonth(selectedMonth);
          setTimeDay("");
          setOpen(true);
        }
      }}>
      <OptionsLoadingContent className="options-selected-date-loading" loading={loading}>
        {selectedLabel}{selectedTime}
      </OptionsLoadingContent> <Icon name="chevron-down" size={14} />
    </button>
    {value > 0 && <span id={id + "-selected"} hidden>{formatOptionsExpiry(value)}</span>}
    {available && <div ref={calendar} id={id} className="testnet-expiry-calendar" data-open={visible} inert={!visible}
      role="group" aria-label="Expiration calendar">
      <div className="testnet-expiry-month">
        {months.length > 1 && <button type="button" className="trade-icon-button" aria-label="Previous expiry month"
          disabled={monthIndex === 0} onClick={() => { setMonth(months[monthIndex - 1]); setTimeDay(""); }}>
          <Icon name="chevron-right" size={16} className="testnet-expiry-previous" />
        </button>}
        <strong aria-live="polite">
          <OptionsLoadingContent className="options-calendar-month-loading" loading={loading}>
            {first && monthName.format(first)}
          </OptionsLoadingContent>
        </strong>
        {months.length > 1 && <button type="button" className="trade-icon-button" aria-label="Next expiry month"
          disabled={monthIndex === months.length - 1} onClick={() => { setMonth(months[monthIndex + 1]); setTimeDay(""); }}>
          <Icon name="chevron-right" size={16} />
        </button>}
      </div>
      <OptionsLoadingContent as="div" className="options-calendar-days-loading" loading={loading} placeholder={
        <div className="testnet-expiry-days testnet-expiry-day-skeletons">
          {weekdays.map(day => <span key={day}>{day}</span>)}
          {Array.from({ length: 35 }, (_, index) => <span key={index}><span className="trade-skeleton" /></span>)}
        </div>
      }>
        <div className="testnet-expiry-days">
          {weekdays.map(day => <span key={day} aria-hidden="true">{day}</span>)}
          {Array.from({ length: dayCount }, (_, index) => {
            const number = index + 1;
            const day = monthKey + "-" + String(number).padStart(2, "0");
            const choices = byDay.get(day);
            return <button key={day} type="button" disabled={!choices}
              style={index === 0 ? { gridColumnStart: firstColumn } : undefined}
              aria-label={dayName.format(new Date(day + "T00:00:00Z"))}
              aria-pressed={day === selectedDay}
              title={choices?.length === 1 ? formatOptionsExpiry(choices[0]) : undefined}
              onClick={() => {
                if (!choices) return;
                if (choices.length === 1) select(choices[0]);
                else setTimeDay(day);
              }}>{number}</button>;
          })}
        </div>
      </OptionsLoadingContent>
      {timeChoices && <div className="testnet-expiry-times" role="group" aria-label="Expiration time (UTC)">
        {timeChoices.map(expiry => <button key={expiry} className="trade-button trade-button--secondary" type="button"
          aria-pressed={expiry === value} onClick={() => select(expiry)}>{formatOptionsExpiry(expiry).slice(11)}</button>)}
      </div>}
    </div>}
  </div>;
}
