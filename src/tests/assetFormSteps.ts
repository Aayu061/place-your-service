import { act } from 'react';

const button = (text: string) =>
  Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes(text)) as HTMLButtonElement;

const setValue = (el: HTMLInputElement | HTMLSelectElement, value: string) => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
};

const selectWithFirst = (text: string) =>
  Array.from(document.body.querySelectorAll('select')).find((s) => new RegExp(text).test(s.options[0]?.text || '')) as HTMLSelectElement;

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

/** Chooses the first real option; the lists come from the made-up brands and models of the test. */
const chooseFirst = async (firstText: string) => {
  const select = selectWithFirst(firstText);
  const option = Array.from(select.options).find((o) => o.value)!;
  await act(async () => setValue(select, option.value));
  await settle();
};

export const pressNext = () => act(async () => button('Next Step').click());

/** Fills in the first two steps of "Register New AC Asset" the way staff do, and stops at the last step. */
export async function fillAssetStepsOneAndTwo() {
  await settle();
  await chooseFirst('Select AC Brand');
  await chooseFirst('Select Model\\.\\.\\.');
  await pressNext();
  for (const placeholder of ['e.g. IDU-DKN-88192', 'e.g. ODU-DKN-77312']) {
    const input = document.body.querySelector(`input[placeholder="${placeholder}"]`) as HTMLInputElement;
    await act(async () => setValue(input, `SN-${placeholder.slice(5, 8)}`));
  }
  const places = Array.from(document.body.querySelectorAll('select')).filter((s) => s.options[0]?.text === 'Choose…');
  for (const select of places) await act(async () => setValue(select, select.options[1].value));
  await pressNext();
}
