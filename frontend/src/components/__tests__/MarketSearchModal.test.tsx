import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import MarketSearchModal from '../MarketSearchModal';

const mockMarkets = [
  { id: 'm1', title: 'Will it rain tomorrow?', category: 'Weather' },
  { id: 'm2', title: 'Will the home team win?', category: 'Sports' },
  { id: 'm3', title: 'Will the price rise?', category: 'Finance' },
];

vi.mock('../../hooks/useMarkets', () => ({
  useMarkets: () => ({ markets: mockMarkets, isLoading: false }),
}));

describe('MarketSearchModal accessibility', () => {
  const onClose = vi.fn();
  const onSelect = vi.fn();

  beforeEach(() => {
    onClose.mockReset();
    onSelect.mockReset();
  });

  function renderModal() {
    return render(
      <MarketSearchModal open onClose={onClose} onSelect={onSelect} />
    );
  }

  it('renders dialog with aria-labelledby pointing to a heading', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    const heading = document.getElementById(labelledBy as string);
    expect(heading).toBeTruthy();
    expect(heading?.textContent).toMatch(/search/i);
  });

  it('exposes combobox semantics on the search input', () => {
    renderModal();
    const input = screen.getByRole('combobox');
    expect(input).toHaveAttribute('aria-expanded');
    expect(input).toHaveAttribute('aria-controls');
    expect(input).toHaveAttribute('aria-activedescendant');
  });

  it('renders results as a listbox with option roles', () => {
    renderModal();
    const listbox = screen.getByRole('listbox');
    expect(listbox).toBeInTheDocument();
    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(0);
  });

  it('navigates results with ArrowDown/ArrowUp and selects with Enter', async () => {
    const user = userEvent.setup();
    renderModal();
    const input = screen.getByRole('combobox');
    input.focus();

    await user.keyboard('{ArrowDown}');
    const firstActive = input.getAttribute('aria-activedescendant');
    expect(firstActive).toBeTruthy();

    await user.keyboard('{ArrowDown}');
    const secondActive = input.getAttribute('aria-activedescendant');
    expect(secondActive).toBeTruthy();
    expect(secondActive).not.toBe(firstActive);

    await user.keyboard('{ArrowUp}');
    expect(input.getAttribute('aria-activedescendant')).toBe(firstActive);

    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('supports Home and End keys to jump to first/last result', async () => {
    const user = userEvent.setup();
    renderModal();
    const input = screen.getByRole('combobox');
    input.focus();

    await user.keyboard('{End}');
    const lastActive = input.getAttribute('aria-activedescendant');
    expect(lastActive).toBeTruthy();

    await user.keyboard('{Home}');
    const firstActive = input.getAttribute('aria-activedescendant');
    expect(firstActive).toBeTruthy();
    expect(firstActive).not.toBe(lastActive);
  });

  it('traps Tab focus within the modal', async () => {
    const user = userEvent.setup();
    renderModal();
    const dialog = screen.getByRole('dialog');
    const focusable = dialog.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    expect(focusable.length).toBeGreaterThan(0);

    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    last.focus();
    await user.tab();
    expect(document.activeElement).toBe(first);

    first.focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(last);
  });

  it('announces result counts via an aria-live region', () => {
    renderModal();
    const live = document.querySelector('[aria-live="polite"]');
    expect(live).toBeTruthy();
    expect(live?.textContent).toMatch(/\d+/);
  });

  it('restores focus to the previously focused trigger on close', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open search';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { rerender } = render(
      <MarketSearchModal open onClose={onClose} onSelect={onSelect} />
    );

    rerender(
      <MarketSearchModal open={false} onClose={onClose} onSelect={onSelect} />
    );

    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });

    document.body.removeChild(trigger);
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    renderModal();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });
});
