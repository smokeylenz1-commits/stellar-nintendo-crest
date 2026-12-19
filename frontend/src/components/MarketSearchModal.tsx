import React, { useEffect, useRef, useState, useMemo } from 'react';

export interface MarketItem {
  id: string | number;
  title: string;
  category?: string;
}

interface MarketSearchModalProps {
  markets?: MarketItem[];
  isOpen: boolean;
  onClose: () => void;
  onSelectMarket: (market: MarketItem) => void;
}

export function MarketSearchModal({
  markets = [],
  isOpen,
  onClose,
  onSelectMarket,
}: MarketSearchModalProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  const headingId = 'market-search-modal-heading';
  const listboxId = 'market-search-modal-listbox';

  const filtered = useMemo(() => {
    if (!query.trim()) return markets.slice(0, 8);
    const q = query.toLowerCase();
    return markets.filter(
      (m) => m.title.toLowerCase().includes(q) || m.category?.toLowerCase().includes(q)
    ).slice(0, 8);
  }, [markets, query]);

  // Reset active index when results change
  useEffect(() => {
    setActiveIndex(-1);
  }, [query, markets]);

  // Restore focus to the previously focused trigger on close
  useEffect(() => {
    if (isOpen) {
      previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
      inputRef.current?.focus();
    } else if (previouslyFocusedRef.current) {
      previouslyFocusedRef.current.focus();
      previouslyFocusedRef.current = null;
    }
  }, [isOpen]);

  // Handle Escape key and Tab focus trap
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'input, button, [href], select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const selectMarket = (market: MarketItem) => {
    onSelectMarket(market);
    onClose();
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (filtered.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? filtered.length - 1 : prev - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(filtered.length - 1);
    } else if (e.key === 'Enter') {
      if (activeIndex >= 0 && activeIndex < filtered.length) {
        e.preventDefault();
        selectMarket(filtered[activeIndex]);
      }
    }
  };

  if (!isOpen) return null;

  const activeOptionId =
    activeIndex >= 0 && activeIndex < filtered.length
      ? `market-search-option-${filtered[activeIndex].id}`
      : undefined;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 pt-20 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        className="w-full max-w-xl rounded-xl border border-white/10 bg-neutral-900 p-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={headingId} className="sr-only">
          Search markets
        </h2>
        <div className="relative flex items-center border-b border-white/10 pb-3">
          <input
            ref={inputRef}
            type="text"
            autoFocus
            role="combobox"
            aria-label="Search markets"
            aria-expanded={filtered.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            placeholder="Search markets (press Esc to exit)..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            className="w-full bg-transparent px-3 py-1.5 text-sm text-white placeholder-neutral-500 focus:outline-none"
          />
        </div>
        <div
          id={listboxId}
          role="listbox"
          aria-label="Market results"
          className="mt-3 max-h-72 overflow-y-auto"
        >
          {filtered.length === 0 ? (
            <p className="py-6 text-center text-xs text-neutral-500">No markets found</p>
          ) : (
            filtered.map((m, index) => (
              <button
                key={m.id}
                id={`market-search-option-${m.id}`}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => selectMarket(m)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                  index === activeIndex
                    ? 'bg-white/10 text-white'
                    : 'text-neutral-200 hover:bg-white/10 hover:text-white'
                }`}
              >
                <span>{m.title}</span>
                {m.category && (
                  <span className="rounded bg-white/5 px-2 py-0.5 text-xs text-neutral-400">
                    {m.category}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
        <div aria-live="polite" className="sr-only">
          {filtered.length === 0
            ? 'No markets found'
            : `${filtered.length} market${filtered.length === 1 ? '' : 's'} found`}
        </div>
      </div>
    </div>
  );
}

export function useMarketSearchShortcut(onToggle: () => void) {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onToggle();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onToggle]);
}

export default MarketSearchModal;
