import assert from 'node:assert/strict';
import test from 'node:test';
import { accounts } from '../src/server/services/accounts';
import { calls } from '../src/server/services/calls';
import type { CallRow } from '../src/server/services/call-store';
import { d1 } from './sqlite-d1';

/** Seconds after an arbitrary, nonzero start (an answered_at of 0 reads as never answered). */
const s = (n: number) => 1_800_000_000_000 + n * 1000;

async function answeredCall(db: D1Database, holdCents: number) {
  await accounts(db).post('acct_alice', 10_000, 'adjustment', 'seed', 'credits');
  await accounts(db).hold('acct_alice', holdCents, 'hold:call_1', 'up to n min');
  await db
    .prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, hold_cents, answered_at, audio_at, created_at) VALUES ('call_1', 'acct_alice', '+15555550100', 'Air Serbia', 'seat', '{}', 'in_progress', ?, ?, ?, ?)`)
    .bind(holdCents, s(0), s(0), s(0))
    .run();
}

test('a call that spent most of its time on hold is billed at half price for those minutes', async () => {
  const db = d1();
  await answeredCall(db, 30 * 25);
  const c = calls(db);
  await c.holdStarted('call_1', s(60));
  await c.holdEnded('call_1', s(60 + 600));
  const row = await c.finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(720) });
  // 12 started minutes, 10 whole ones on hold: 2 x 25 + 10 x 12.5
  assert.equal(row!.cost_cents, 50 + 125);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 10_000 - 175);
});

test('a hold still open at hangup is billed at half price up to the end', async () => {
  const db = d1();
  await answeredCall(db, 30 * 25);
  await calls(db).holdStarted('call_1', s(0));
  const row = await calls(db).finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(600) });
  assert.equal(row!.cost_cents, 125);
  // The open hold is closed on the row too, so usage and the account page count it.
  const after = await calls(db).byId('call_1');
  assert.equal(after!.hold_since, null);
  assert.ok(after!.hold_seconds > 0, 'the hold still open at hangup is saved');
});

test('extending a call on hold holds more credits, all released when it ends, and the bill never passes what was held', async () => {
  const db = d1();
  await answeredCall(db, 5 * 25);
  const c = calls(db);
  const row = (await c.byId('call_1'))!;
  assert.equal(await c.extend(row, 15, 25, 1, s(5 * 60)), 15);
  assert.equal((await c.byId('call_1'))!.hold_cents, 20 * 25);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 10_000 - 20 * 25);
  // Ran 40 minutes with no hold recorded: capped at the 20 minutes held.
  const done = await c.finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(40 * 60) });
  assert.equal(done!.cost_cents, 20 * 25);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 10_000 - 20 * 25);
});

test('an extension the balance cannot cover a minute of is refused and holds nothing', async () => {
  const db = d1();
  await answeredCall(db, 5 * 25);
  await accounts(db).post('acct_alice', -(10_000 - 5 * 25 - 20), 'adjustment', 'drain', 'leave 20 cents');
  const c = calls(db);
  assert.equal(await c.extend((await c.byId('call_1'))!, 15, 25, 1, s(5 * 60)), 0);
  assert.equal((await c.byId('call_1'))!.hold_cents, 5 * 25);
});

test('a call on hold at its limit pays for its extension with the credits its half-price hold left unused', async () => {
  const db = d1();
  // Delta: $7.75 in the account, 30 minutes held at full price, on hold from minute 2 on.
  await answeredCall(db, 30 * 25);
  await accounts(db).post('acct_alice', -(10_000 - 31 * 25), 'adjustment', 'drain', 'leave $7.75');
  const c = calls(db);
  await c.holdStarted('call_1', s(90));
  // 2 minutes talking and 28 on hold cost $4, so $3.50 of the hold is unused: 15 more minutes.
  assert.equal(await c.extend((await c.byId('call_1'))!, 15, 25, 1, s(30 * 60)), 15);
  assert.equal(await accounts(db).balanceCents('acct_alice'), 0);
  const done = await c.finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(45 * 60) });
  // 45 minutes, 43 of them on hold.
  assert.equal(done!.cost_cents, 2 * 25 + Math.ceil((43 * 25) / 2));
});

/** A live call as the credit projection sees it: its row, next limit, price, and whether it holds or talks from now on. */
const projected = (row: CallRow, limitAt: number, holding: boolean) => ({ ...row, limitAt, pricePerMinuteCents: 25, holding });

/**
 * Where the live calls' limits come up in turn, each taking what extend grants it there, `want`
 * minutes at most: the limit at which `target` gets nothing. A call before it that gets nothing
 * ends there, and its unused credits go back to the account.
 */
async function extendInTurn(db: D1Database, limits: Record<string, number>, want: Record<string, number>, target: string): Promise<number> {
  const c = calls(db);
  const n: Record<string, number> = {};
  for (;;) {
    // On a tie the other calls go first.
    const [id] = Object.keys(limits).sort((a, b) => limits[a] - limits[b] || Number(a === target) - Number(b === target));
    n[id] = (n[id] ?? 0) + 1;
    const minutes = await c.extend((await c.byId(id))!, want[id], 25, n[id], limits[id]);
    if (minutes) limits[id] += minutes * 60_000;
    else if (id === target) return limits[id];
    else {
      await c.finish(id, { status: 'completed', pricePerMinuteCents: 25, at: limits[id] });
      delete limits[id];
    }
  }
}

test('a hold short of credits is projected to wrap up exactly where extend stops granting more', async () => {
  const { lowCreditDeadline, projectCredits } = await import('../src/server/services/call-store');
  const db = d1();
  // 30 minutes held at full price, on hold from minute 1.5, and nothing left in the account: the
  // $3.50 the half-price hold left unused funds 14 minutes at the limit, short of a full 15.
  await answeredCall(db, 30 * 25);
  await accounts(db).post('acct_alice', -(10_000 - 30 * 25), 'adjustment', 'drain', 'leave nothing');
  const c = calls(db);
  await c.holdStarted('call_1', s(90));
  const projected = lowCreditDeadline(projectCredits({ ...(await c.byId('call_1'))!, limitAt: s(30 * 60), pricePerMinuteCents: 25, holding: true }, [], 0, s(20 * 60)));
  // Each limit takes what extend grants there; the call wraps up at the first that gets nothing.
  let limit = s(30 * 60);
  const granted: number[] = [];
  for (let n = 1; ; n++) {
    const minutes = await c.extend((await c.byId('call_1'))!, 15, 25, n, limit);
    if (!minutes) break;
    granted.push(minutes);
    limit += minutes * 60_000;
  }
  assert.ok(granted[0] < 15 && granted.length > 1, `short, and half-price hold leaves credits for more: ${granted}`);
  assert.equal(projected, limit);
  // Credits for a full extension: nothing to warn about.
  assert.equal(lowCreditDeadline(projectCredits({ ...(await c.byId('call_1'))!, limitAt: s(30 * 60), pricePerMinuteCents: 25, holding: true }, [], 15 * 25, s(20 * 60))), null);
});

test('calls on hold together share the balance: each is projected to wrap up where the limits before it leave it nothing', async () => {
  // ps06756's three calls to car shippers (Dec 18) each saw the whole $2.24 as its own, and each
  // was told it had 24 minutes. Here two calls answered 5 seconds apart, each 30 minutes held at
  // full price and on hold from minute 25, with $4 left: alone, either holds its next 15 minutes in full.
  const { lowCreditDeadline, projectCredits } = await import('../src/server/services/call-store');
  const db = d1();
  await accounts(db).post('acct_alice', 2 * 30 * 25 + 400, 'adjustment', 'seed', 'credits');
  for (const [id, at] of [['call_1', s(0)], ['call_2', s(5)]] as const) {
    await accounts(db).hold('acct_alice', 30 * 25, `hold:${id}`, 'up to 30 min');
    await db
      .prepare(`INSERT INTO calls (id, account_id, to_number, business, goal, brief, status, hold_cents, answered_at, audio_at, hold_since, created_at) VALUES (?, 'acct_alice', '+15555550100', 'Montway', 'quote', '{}', 'in_progress', ?, ?, ?, ?, ?)`)
      .bind(id, 30 * 25, at, at, at + 25 * 60_000, at)
      .run();
  }
  const c = calls(db);
  const now = s(28 * 60);
  const [one, two] = [projected((await c.byId('call_1'))!, s(30 * 60), true), projected((await c.byId('call_2'))!, s(30 * 60 + 5), true)];
  assert.equal(lowCreditDeadline(projectCredits(two, [], 400, now)), null, 'alone, its next extension is covered');
  const shared = lowCreditDeadline(projectCredits(two, [one], 400, now));
  // The first call's limit takes $3.13 of the $4, and the second's gets what is left.
  assert.equal(shared, await extendInTurn(db, { call_1: s(30 * 60), call_2: s(30 * 60 + 5) }, { call_1: 15, call_2: 15 }, 'call_2'));
  // 5 minutes at its limit, then shorter ones: out at minute 40, where alone it would hold to minute 66.
  assert.equal(shared, s(40 * 60 + 5));
});

test('a call talking from now on is projected to run out where two-minute talk extensions stop, sooner than if it held', async () => {
  // vera's call to T-Mobile (Dec 18): the user was on it, mostly talking between short holds. The
  // warning projected the hold under way to the end, and the call hung up 7 minutes before it said.
  const { projectCredits } = await import('../src/server/services/call-store');
  const db = d1();
  await answeredCall(db, 30 * 25);
  await accounts(db).post('acct_alice', -(10_000 - 30 * 25 - 200), 'adjustment', 'drain', 'leave $2');
  const c = calls(db);
  await c.holdStarted('call_1', s(90));
  await c.holdEnded('call_1', s(20 * 60));
  const row = (await c.byId('call_1'))!;
  const now = s(25 * 60);
  const talking = projectCredits(projected(row, s(30 * 60), false), [], 200, now);
  const holding = projectCredits(projected(row, s(30 * 60), true), [], 200, now);
  assert.ok(talking.runsOutAt! < holding.runsOutAt!, `talking ${talking.runsOutAt}, holding ${holding.runsOutAt}`);
  assert.equal(talking.runsOutAt, await extendInTurn(db, { call_1: s(30 * 60) }, { call_1: 2 }, 'call_1'));
});


test('a call answered without its audio ever reaching us fails and is free', async () => {
  const db = d1();
  await answeredCall(db, 4 * 25);
  await db.prepare(`UPDATE calls SET audio_at = NULL WHERE id = 'call_1'`).run();
  // Telnyx couldn't connect the media stream; the business heard silence and hung up after 7s.
  const row = await calls(db).finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(7) });
  assert.equal(row!.status, 'failed');
  assert.equal(row!.cost_cents, 0);
  assert.equal(row!.error, 'the call audio never connected');
  assert.equal(await accounts(db).balanceCents('acct_alice'), 10_000);
});

test('audio reaching us makes an answered call billable', async () => {
  const db = d1();
  await answeredCall(db, 4 * 25);
  await db.prepare(`UPDATE calls SET audio_at = NULL WHERE id = 'call_1'`).run();
  await calls(db).audioArrived('call_1', s(1));
  await calls(db).audioArrived('call_1', s(30));
  const row = await calls(db).finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(7) });
  assert.equal(row!.status, 'completed');
  assert.equal(row!.audio_at, s(1));
  assert.equal(row!.cost_cents, 25);
});

test('a call whose audio drops partway and never comes back fails and is free', async () => {
  const db = d1();
  await answeredCall(db, 4 * 25);
  // Talking for 40s, then the stream dropped; the business hung up on the silence 12s later.
  await calls(db).audioLost('call_1', s(40));
  await calls(db).audioLost('call_1', s(45));
  const row = await calls(db).finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(52) });
  assert.equal(row!.status, 'failed');
  assert.equal(row!.cost_cents, 0);
  assert.equal(row!.error, 'lost the call audio and could not reconnect it');
  assert.equal(await accounts(db).balanceCents('acct_alice'), 10_000);
});

test('audio that comes back after a drop, or drops as they hang up, bills the call as usual', async () => {
  const db = d1();
  await answeredCall(db, 4 * 25);
  await calls(db).audioLost('call_1', s(40));
  await calls(db).audioArrived('call_1', s(48));
  const back = await calls(db).finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(90) });
  assert.equal(back!.status, 'completed');
  assert.equal(back!.audio_lost_at, null);
  assert.equal(back!.audio_at, s(0));
  assert.equal(back!.cost_cents, 50);

  const hangup = d1();
  await answeredCall(hangup, 4 * 25);
  await calls(hangup).audioLost('call_1', s(89));
  const row = await calls(hangup).finish('call_1', { status: 'completed', pricePerMinuteCents: 25, at: s(90) });
  assert.equal(row!.status, 'completed');
  assert.equal(row!.cost_cents, 50);
});

test('an Italian or French hold request starts a hold', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  const it = new HoldMeter();
  assert.equal(it.them("Eh... aspetti un attimo eh, signora, la metto un attimino in, in, in attesa un attimino solo eh", s(0))?.type, 'start');
  const fr = new HoldMeter();
  assert.equal(fr.them('Ne quittez pas, je vous mets en attente.', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('Allora, ho trovato un bilocale al terzo piano.', s(0)), null);
});

test('a Portuguese or French queue starts a hold, and the person who answers it ends it', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // call_jvf7hhvgziq5ve5g: Apple's São Paulo store transferred us and the time limit hung up in its queue,
  // with no hold counted, because nothing in Portuguese read as one.
  const apple = new HoldMeter();
  assert.equal(apple.them('Para repetir o menu, pressione Aguarde na linha enquanto transferimos sua ligação As chamadas são gravadas', s(0))?.type, 'start');
  assert.equal(apple.them('. Deixe-me localizar alguém para ajudá-lo. Obrigado por ter ligado para a Apple', s(20)), null);
  assert.equal(apple.them('Assistência técnica, bom dia, sou a Érica, com quem eu falo?', s(200))?.type, 'end');
  // call_u8u6vb1yqcxai6e9, the retry: our caller's "vendo aqui" and "perfeito, obrigado" back to the
  // recording ended the hold at 0s, and the time limit hung up in the same queue again.
  const retry = new HoldMeter();
  assert.equal(retry.them('Podemos resolver vários problemas pelo telefone ou chat. Para encontrar a melhor solução para seu problema, visite support ponto apple ponto com ou aguarde na linha e iremos transferi-lo para o Suporte da Apple. As chamadas são gravadas e transcritas para avaliação.', s(0))?.type, 'start');
  retry.caller('Vendo aqui.', s(1));
  assert.equal(retry.them('A Garantia Limitada da Apple é somada aos seus direitos como consumidor. Para saber mais, visite apple ponto com barra legal. Deixe-me localizar alguém para ajudá-lo', s(50)), null);
  retry.caller('Perfeito, obrigado.', s(51));
  assert.equal(retry.them('Obrigado por ter ligado para a Apple. A chamada são respondidas na ordem em que são recebidas. Obrigado por sua paciência. A Apple tem a alegria de oferecer uma seleção de músicas enquanto você espera.', s(63)), null);
  assert.ok(retry.holding());
  // Its phone menu is part of the wait too, not someone talking to our caller.
  const menu = new HoldMeter();
  assert.equal(menu.them('Aguarde na linha enquanto transferimos sua ligação. Se você estiver ligando para falar sobre um iPhone, pressione um. Para iPad, pressione três.', s(0))?.type, 'start');
  menu.caller('Tá, vamos ver se é esse.', s(1));
  assert.equal(menu.them('Para repetir o menu, pressione jogo da velha', s(40)), null);
  assert.ok(menu.holding());
  assert.equal(new HoldMeter().them('Você está na posição dois nesta fila; por favor, aguarde para ser atendido.', s(0))?.type, 'start');
  // Costco Saint-Jérôme: "patienter" was missed where "patientez" was not.
  const costco = new HoldMeter();
  assert.equal(costco.them("Pour rejoindre l'administration, Veuillez patienter pendant que je transfère votre appel.", s(0))?.type, 'start');
  assert.equal(costco.them('Costco Saint-Jérôme bonjour, comment je peux vous aider?', s(90))?.type, 'end');
  assert.equal(new HoldMeter().them('Veuillez rester en ligne pour parler au prochain représentant.', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them("Nous recevons actuellement un nombre important d'appels.", s(0))?.type, 'start');
  // Walmart Laval's queue: our caller's "Oui," to the recording no longer ends the wait; the person who answers does.
  const walmart = new HoldMeter();
  assert.equal(walmart.them("Veuillez patienter. Votre appel peut être enregistré. Tous nos conseillers sont actuellement occupés. Merci de votre patience.", s(4))?.type, 'start');
  walmart.caller('Oui,', s(5));
  assert.equal(walmart.them('Nous vous remercions de votre patience, un conseiller va vous répondre sous peu.', s(60)), null);
  assert.equal(walmart.them('allô', s(134)), null);
  walmart.caller('bonjour. Euh... vous êtes bien au Walmart Laval Ouest ? Parfait', s(135));
  assert.deepEqual(walmart.them('Oui', s(139)), { type: 'end', at: s(134), seconds: 130 });
  // A menu offering to wait, a request for paperwork and a greeting are not holds.
  for (const line of ['Se preferir aguardar em silêncio, pressione quatro.', 'Antes de prosseguir com a ligação, tenha em mãos sua ordem de serviço ou o número do CPF.', "Merci d'appeler l'Entrepôt Costco."]) {
    assert.equal(new HoldMeter().them(line, s(0)), null, line);
  }
});

test('our caller telling the queue it is still holding keeps the hold', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  for (const said of ['Still waiting for the next available agent.', 'holding on this end.', "still on the line. I'll wait for a live agent.", 'on hold.']) {
    const q = new HoldMeter();
    assert.equal(q.them('Thank you for your continued patience. All agents are still assisting other callers. Please hold.', s(0))?.type, 'start');
    assert.equal(q.them('Para continuar en espera, no cuelgue.', s(30)), null);
    q.caller(said, s(31));
    assert.equal(q.them('Thank you for your continued patience. Please hold, and your call will be answered in the order it was received.', s(90)), null, said);
    assert.ok(q.holding(), said);
  }
});

test('the queue recordings our calls hear in English start a hold, and keep one going', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Each heard on our calls, where another phrase happened to start the hold. Alone, none read as a
  // wait, and mid-hold one counted as someone talking, which our caller's next line could take for
  // a person back.
  for (const line of [
    'Please continue to hold.',
    'Hold, please.',
    "Thank you. We're connecting you now.",
    'Your call is being connected.',
    'We are experiencing higher than normal call volume.',
    'Due to high call volumes, wait times may be longer than usual.',
    'Your estimated wait is five minutes.',
  ]) {
    assert.equal(new HoldMeter().them(line, s(0))?.type, 'start', line);
    const q = new HoldMeter();
    assert.equal(q.them('Please hold for the next available agent.', s(0))?.type, 'start');
    assert.equal(q.them(line, s(60)), null, line);
    q.caller('Yes, I am calling about an order I placed last week.', s(61));
    assert.equal(q.them('Thank you for your patience.', s(120)), null, line);
    assert.ok(q.holding(), line);
  }
  // Put through straight to someone who greets us: no hold (Luma Hotel's front desk).
  assert.equal(new HoldMeter().them('Connecting you to the front desk. Good evening, this is the front desk of Luma Hotel San Francisco. How may I assist you?', s(0)), null);
});

test('the queue recordings our calls hear in Spanish start a hold, and keep one going', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // A clinic's queue in Spain: none of it read as a wait, so 12 minutes in the queue were billed at
  // full price and the call was cut off at its limit, still queued (call_9vca02567495yvoh, Dec 7).
  for (const line of [
    'Si desea conocer nuestra política de privacidad pulse cero, en caso contrario manténgase a la espera.',
    'Gracias por su paciencia, sabemos que su tiempo es valioso y lamentamos la espera.',
    'En este momento todos nuestros agentes están ayudando a otros usuarios, pero estaremos con usted lo antes posible.',
    'Esta llamada será grabada por motivos de calidad.',
    'Le informamos que su llamada va a ser grabada por motivos asistenciales y de calidad.',
  ]) {
    assert.equal(new HoldMeter().them(line, s(0))?.type, 'start', line);
  }
  // Its loop also reminds callers of the opening hours, with no hold words in it. Heard again, it is
  // the recording going round, and our caller asking it for an appointment is not someone back.
  const hours = 'Le recordamos que nuestro horario de atención telefónica es de lunes a viernes de las ocho a las veintiuna horas.';
  const loop = `Gracias por su paciencia, sabemos que su tiempo es valioso y lamentamos la espera. ${hours} `;
  const q = new HoldMeter();
  assert.equal(q.them(loop + loop, s(38))?.type, 'start');
  q.caller('Disculpa, ¿me podrías ayudar a reservar una cita de reumatología, por favor?', s(39));
  assert.equal(q.them(hours, s(436)), null);
  q.caller('¿Aló? Quería saber si me podrías ayudar a reservar una cita.', s(437));
  // Cut off where our caller spoke over it, the part heard is still the same recording.
  assert.equal(q.them('Le recordamos que nuestro horario de atención telefónica es de lunes a', s(500)), null);
  q.caller('¿Me escuchas?', s(501));
  assert.equal(q.them(loop, s(560)), null);
  // Our caller's "uh-huh" between the recording's words answers nobody.
  assert.equal(q.them('Gracias', s(600)), null);
  q.caller('Ajá', s(600.5));
  assert.equal(q.them('por su paciencia, sabemos que su tiempo es valioso y lamentamos la espera.', s(601)), null);
  assert.ok(q.holding());
  // The person who picks up ends it.
  assert.deepEqual(q.them('Clínica Atenea, buenos días, le atiende Marta, ¿en qué puedo ayudarle?', s(700)), { type: 'end', at: s(700), seconds: 662 });
  // A short line said twice is a person, not a recording: answered, the hold ends where it was said.
  const p = new HoldMeter();
  assert.equal(p.them('Por favor espere.', s(0))?.type, 'start');
  assert.equal(p.them('¿Hola? ¿Sí?', s(60)), null);
  assert.equal(p.them('¿Hola? ¿Sí?', s(66)), null);
  p.caller('Hola, quería reservar una cita de reumatología.', s(67));
  assert.deepEqual(p.them('Claro, ¿para qué día?', s(70)), { type: 'end', at: s(66), seconds: 66 });
});

test('a queue of busy "reps" is a hold', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // The Glaucoma Center of San Francisco queued the caller after it pressed 1 for appointments; the
  // hold went unseen, so the call was cut off at its 4 minute limit while waiting for a person.
  const queue = 'For any billing questions, please press three... to leave a non-urgent message, please press six. All of our reps are currently busy with a call. Please select one to stay on the call queue or select two to be sent to voicemail';
  assert.equal(new HoldMeter().them(queue, s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('All reps are currently busy.', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('Please stay on the call queue.', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('Our reps can help you with billing, press three.', s(0)), null);
});

test('a Japanese agent back from a hold ends it, and a hold request in Japanese starts one', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // freee's company-setup desk: the opening "しばらくお待ち" started a hold that nothing in Japanese
  // could end, and 17 minutes of conversation were billed as hold, past the call's time limit.
  const desk = new HoldMeter();
  assert.equal(desk.them('順番におつなぎいたしますので、しばらくお待ち', s(0))?.type, 'start');
  assert.equal(desk.them(' お電話ありがとうございます、フリー会社設立サポート窓口の赤間と申します', s(2))?.type, 'end');
  // Asked to wait while the rep checks: our caller's polite yes keeps the hold, the rep's return ends it.
  assert.equal(desk.them('なるほどですね。少々確認いたしますので、お時間いただいてもよろしいでしょうか', s(60))?.type, 'start');
  assert.equal(desk.caller('はい、大丈夫です、お願いします。', s(61)), null);
  assert.equal(desk.them('ありがとうございます。', s(73)), null);
  assert.equal(desk.them('お客様お時間いただきありがとうございます', s(250)), null);
  const back = desk.caller('いえ、こちらこそ。', s(251)) ?? desk.them('はい、で、こちらですね', s(255));
  assert.deepEqual(back, { type: 'end', at: s(250), seconds: 190 });
  // JTB: "確認をいたしますので少々お待ち…" then "お待たせいたしました".
  const jtb = new HoldMeter();
  assert.equal(jtb.them('はい。かしこまりました、ちょっと確認をいたしますので少々お待ちいただけますでしょうか', s(0))?.type, 'start');
  assert.equal(jtb.caller('はい、お願いします。', s(1)), null);
  jtb.them('おそれ入ります、お待たせいたしました', s(68));
  assert.equal((jtb.caller('はい。', s(69)) ?? jtb.them('確認したところ、お申し込みについてなんですけれども', s(70))), null);
  assert.equal(jtb.caller('そうなんですね、他の方法はありますか?', s(71)), null);
  // Back-dated to the rep's return, which the rest of their sentence ran on from.
  assert.deepEqual(jtb.them('はい', s(80)), { type: 'end', at: s(68), seconds: 68 });
});

test("someone saying they'll stay on the line until we have the details is waiting on us, not holding us", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // The Coronet's leasing bot, while our caller waited on an unanswered question.
  assert.equal(new HoldMeter().them("Thank you for the update. I'll stay on the line until you have those details from Nick. Hello? I wanna make sure I haven't lost you", s(0)), null);
  assert.equal(new HoldMeter().them("We'll stay on the line while you look that up.", s(0)), null);
  assert.equal(new HoldMeter().them('Please stay on the line, your call will be answered shortly.', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('Remain on the line for the next available agent.', s(0))?.type, 'start');
});

test('with the user on the call, the business talking again ends the hold, since the user is the one answering', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // DigiKey (call_lipwc0scdxtdawyh, Dec 16): Nick joined, the rep said "let me check on this a little
  // bit more" and then talked with him for 14 minutes. Our caller goes quiet while the user is on, so
  // nothing answered the rep, and all 14 minutes were billed as hold at half price.
  const digikey = new HoldMeter();
  digikey.userOnLine(true);
  assert.equal(digikey.them("Yeah, no problem. I'm still pulling up your order Let me check on this a little bit more", s(0))?.type, 'start');
  assert.equal(digikey.them(' Mm-hmm', s(20)), null);
  assert.deepEqual(digikey.them(' Is this eleven East Washington Street, the... A freight', s(30)), { type: 'end', at: s(30), seconds: 30 });
  // A queue the user waits in with them stays a hold: its recordings, its menu, a word or a hum.
  const queue = new HoldMeter();
  queue.userOnLine(true);
  assert.equal(queue.them('Please hold while I transfer you.', s(0))?.type, 'start');
  for (const [line, at] of [['Your call is important to us. Please continue to hold.', 30], ['For billing, press one. ', 60], ['Okay.', 70], ['Mm-hmm. ', 80]] as const) {
    assert.equal(queue.them(line, s(at)), null, line);
  }
  assert.ok(queue.holding());
  // Once they hand the call back, our caller answers again, and a hold ends on its answer as before.
  const back = new HoldMeter();
  back.userOnLine(true);
  back.userOnLine(false);
  assert.equal(back.them('Let me check on that for you.', s(0))?.type, 'start');
  assert.equal(back.them(' Okay, I found your order, it ships Friday.', s(40)), null);
  assert.ok(back.holding());
});

test("a survey asking us to take a moment to rate the call is not a hold", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  const { asksUsToWait } = await import('../src/server/voice/handoff');
  // A clinic's line played its satisfaction survey once the rep left, and its "take a moment" started
  // a person's hold: a survey's line can sit open well past a call's limit on a hold nobody returns to
  // (call_mwa0c075yegyt7ct, Dec 16).
  for (const line of [
    'Your voice is important to us. Please take a moment and let us know how we did. Was your issue resolved? Press 1 for yes or 2 for no',
    'Please take a moment to rate your experience today.',
    'Would you take a minute to complete a short survey about this call?',
  ]) {
    assert.equal(new HoldMeter().them(line, s(0)), null, line);
    assert.equal(asksUsToWait(line), false, line);
  }
  // Asking us to hold a moment still is one.
  assert.equal(new HoldMeter().them('Please hold a moment while I check.', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('Take a moment, let me look that up for you.', s(0))?.type, 'start');
});

test("someone offering to wait while we find something is waiting on us, not holding us", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  const { asksUsToWait } = await import('../src/server/voice/handoff');
  // Apple's order line asked for the web order number and offered to wait while we found it: its "a
  // moment" read as a request to hold, and the talk that followed was billed as a person's hold at
  // half price until our caller answered (call_zbn22mc7kgp1vhvu, Dec 16).
  for (const line of [
    "Okay, please give me your web order number. If you need a moment to locate it, I'll wait.",
    "Okay, I'll wait. Just tell me when you're ready",
    'Take your time, I can wait a minute.',
    "No rush. Let me know when you're ready.",
    "If you need a few minutes to find it, we'll hold for you.",
  ]) {
    assert.equal(new HoldMeter().them(line, s(0)), null, line);
    assert.equal(asksUsToWait(line), false, line);
  }
  // Mid-hold, their offer to wait is them talking to our caller, so our caller's answer ends the hold there.
  const apple = new HoldMeter();
  assert.equal(apple.them('Please hold while I look that up.', s(0))?.type, 'start');
  assert.equal(apple.them("Okay, I found it. If you need a moment to get your zip code, I'll wait.", s(60)), null);
  apple.caller('It is 90210.', s(62));
  assert.deepEqual(apple.them('Thank you.', s(64)), { type: 'end', at: s(60), seconds: 60 });
  // Asking us to wait is still a hold, said alongside an offer or not.
  for (const line of [
    "If you can wait a moment, I'll check with my manager.",
    "Take your time. Actually, one moment please, I'll be right back.",
    "Let me know when you're ready. I'm transferring you now.",
  ]) {
    assert.equal(new HoldMeter().them(line, s(0))?.type, 'start', line);
  }
  // And a queue holding our place in line is still a hold.
  assert.equal(new HoldMeter().them("We'll hold your place in line.", s(0))?.type, 'start');
});

test("a rep's return after minutes of silence ends the hold then, not at their last words before it", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Buck Mason: "is it okay if I put you a brief hold while I go look", then "Okay. Alright", five
  // minutes in the stockroom, and "Hello, still there" with no punctuation in between.
  const clerk = new HoldMeter();
  assert.equal(clerk.them('Okay, is it okay if I put you a brief hold while I go', s(26))?.type, 'start');
  assert.equal(clerk.caller('Sure, no problem.', s(27)), null);
  assert.equal(clerk.them(' look', s(28)), null);
  assert.equal(clerk.them(' Okay. Alright', s(31)), null);
  assert.deepEqual(clerk.them(' Hello, still there', s(340)), { type: 'end', at: s(340), seconds: 314 });
  // The same return answered by our caller instead of a "still there".
  const rep = new HoldMeter();
  assert.equal(rep.them('Let me check in the back.', s(0))?.type, 'start');
  assert.equal(rep.them(' Alright', s(3)), null);
  assert.equal(rep.them(' so we do have the black one in small', s(300)), null);
  assert.equal(rep.caller('Great, can you hold it for me?', s(301)), null);
  assert.deepEqual(rep.them(' Sure', s(310)), { type: 'end', at: s(300), seconds: 300 });
});

test('the rest of the sentence that asked us to hold, and our caller speaking into the quiet minutes later, are no one back from it', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // UPS, Dec 11 (call_ywl494udufvtirb6): with the owner on the line, the agent said "Please be on
  // hold, I will connect to the supervisor". The hold started at "on hold", and the rest of her
  // sentence was taken for her talking again on hold. The owner hung up ten minutes in, our caller
  // came back on to a quiet line, and when the supervisor said "Hello" nine minutes after that, our
  // caller's words were taken for an answer to the end of her sentence: the hold ended back-dated to
  // it, "off hold after 0s", and 19 minutes on hold were billed at full price.
  const ups = new HoldMeter();
  assert.equal(ups.them("I'm sorry, I cannot transfer to the facility, but I can transfer you to the supervisor. Please be on hold, I will", s(0))?.type, 'start');
  assert.equal(ups.them(' connect to the supervisor', s(1)), null);
  ups.caller("Hi, I'm back on. Sorry, I didn't catch that. Could you say that again?", s(613));
  assert.equal(ups.them('Hello', s(1129)), null);
  ups.caller("Hi, yes, I'm calling about two packages we need held for pickup today.", s(1130));
  assert.deepEqual(ups.them('Mm. Hello', s(1140)), { type: 'end', at: s(1129), seconds: 1129 });

  // Either alone cut a hold short. The rest of a hold request is part of it, even when our caller
  // answers it at once...
  const split = new HoldMeter();
  assert.equal(split.them('Please be on hold, I', s(0))?.type, 'start');
  assert.equal(split.them(' will connect to the supervisor', s(1)), null);
  split.caller('Thank you. Could you also tell me when the trailer gets sorted?', s(3));
  assert.equal(split.them(' Hello', s(300)), null);
  assert.ok(split.holding(), 'still on hold until our caller answers the one who came back');

  // ...and their words on hold are not what our caller answers when it speaks minutes later, into the quiet.
  const rep = new HoldMeter();
  assert.equal(rep.them('Let me check in the back.', s(0))?.type, 'start');
  assert.equal(rep.them(' Alright', s(3)), null);
  rep.caller('Hello? Are you still there?', s(400));
  assert.equal(rep.them(' Yes, sorry, so we do have the black one in small', s(420)), null);
  rep.caller('Great, can you hold it for me?', s(422));
  assert.deepEqual(rep.them(' Sure', s(430)), { type: 'end', at: s(420), seconds: 420 });
});

test("a rep checking in mid-hold, and our caller's \"that's no problem\", keep the hold going", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // SimonMed Imaging, Dec 1 (call_4rd2ttujz8eubci7): a hold, the rep back for a moment with "We are
  // still on queue. Please bear with me. Maybe in", our caller's "That's no problem, thank you.", and
  // four more silent minutes while she waited on the queue. The reply was taken for an answer to
  // someone back from the hold, the silence wasn't a hold, and the call ran into its 20-minute limit
  // without the extension a hold gets.
  const rep = new HoldMeter();
  assert.equal(rep.them('Let me check whether we have anything earlier.', s(607))?.type, 'start');
  assert.equal(rep.them(' We are still on queue. Please bear with me. Maybe in', s(821)), null);
  assert.equal(rep.caller("That's no problem, thank you.", s(822)), null);
  assert.equal(rep.them(' Okay, thank you so much', s(830)), null);
  assert.ok(rep.holding(), 'still on hold while she waits on the queue');
  for (const reply of ["That's fine, I'll wait.", "That's totally okay.", 'Not a problem, no rush.']) {
    const again = new HoldMeter();
    again.them('Please bear with me.', s(0));
    again.them(' Still checking, sorry', s(60));
    again.caller(reply, s(61));
    assert.equal(again.them(' Okay', s(70)), null, reply);
    assert.ok(again.holding(), reply);
  }
});

test("a rep talking over our caller's \"sure, no problem\" is not answered by it: the hold runs on until she is back", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Walmart, Dec 2 (call_49kpacpefgjinuuk): the rep asked to put us on a brief hold "while I get my
  // supervisor regarding it", still talking over our caller's "Sure, no problem.". The transcript came
  // in as "Sure," / "regarding" / "no" / "it" / "problem.", the bare "no" was taken for an answer to
  // "regarding", and the hold ended after 9s: the 2 minutes 20 she was away were billed at full price.
  const rep = new HoldMeter();
  assert.equal(rep.them('Sure, I can do that. Just give me a moment. I would put you on a brief hold, would that be okay while I get my supervisor', s(0))?.type, 'start');
  rep.caller('Sure,', s(1));
  assert.equal(rep.them(' regarding', s(10), true), null);
  rep.caller(' no', s(10.5));
  assert.equal(rep.them(' it', s(11), true), null);
  rep.caller(' problem.', s(12));
  assert.equal(rep.them(' Thank you', s(14)), null);
  assert.ok(rep.holding(), 'still on hold while she gets her supervisor');
  assert.deepEqual(rep.them(" Hi, hi Alex. I'm really sorry it took me too long.", s(157)), { type: 'end', at: s(157), seconds: 157 });
  // Their words once our caller's reply has finished playing still answer it, as before.
  const after = new HoldMeter();
  after.them('Let me check in the back.', s(0));
  after.them(' so we do have the black one in small', s(300));
  after.caller('Great, can you hold it for me?', s(301));
  assert.deepEqual(after.them(' Sure', s(310)), { type: 'end', at: s(300), seconds: 300 });
});

test("our caller's hum over hold music is not an answer: the hold runs on until a person is back", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Amtrak Customer Relations, Nov 30 (call_g6i3d5xx6h2vss6m): 39 minutes of a queue playing songs,
  // and GPT-Live hummed "Mm." along every minute or so. The session kept each hum off the line, but
  // the hold took it for our caller answering the lyrics: the hold ended at every hum, half of the
  // wait was billed at full price, no hold lasted long enough for the low-credit email, and the
  // customer's credits ran out 15 minutes before the warning said.
  const queue = new HoldMeter();
  assert.equal(queue.them('All of our customer relations representatives are still assisting other customers.', s(0))?.type, 'start');
  assert.equal(queue.them(" Oh, when everything's crazy and you're feeling blue, you know that I'm the one that you can turn to.", s(20)), null);
  for (const hum of ['Mm.', 'Mmm.', 'Uh.', 'Oh.', 'Um', '[breath]']) {
    assert.equal(queue.caller(hum, s(21)), null);
    assert.equal(queue.them(' cause I love you and you love me.', s(40)), null, `"${hum}" ended the hold`);
  }
  assert.equal(queue.holding(), true);
  // A person who is back, answered for real, still ends it, back-dated to when they spoke.
  assert.equal(queue.them(' Hi, this is Janaya. Can I get the reservation number?', s(600)), null);
  assert.equal(queue.caller('Sure, it is seven seven four seven two.', s(601)), null);
  assert.deepEqual(queue.them(' Okay', s(610)), { type: 'end', at: s(600), seconds: 600 });
});

test("our caller's chatter between a queue's announcements is not an answer: the hold runs on until a person is back", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Orange County Clerk of Courts, Dec 10 (call_gi11qup0s8xdtsdk): between rounds of the queue's
  // announcement, which ends "Thank you", GPT-Live filled the wait with "Yep. Waiting. Just waiting.
  // Patient here. M-more than willing to wait." Not all of it read as only acknowledging, so it was
  // taken for an answer to the announcement's "Thank you": the hold ended back-dated to it, and the
  // three minutes to the next round were billed at full price.
  const queue = new HoldMeter();
  const round = (at: number) =>
    [
      queue.them('Thank you for your patience. ', s(at)),
      queue.them('All of our service representatives are still busy. ', s(at + 4)),
      queue.them('For faster service, please visit our enhanced website at W W W dot My Orange Clerk dot com. ', s(at + 8)),
      queue.them('Thank', s(at + 13)),
    ].filter(Boolean);
  assert.deepEqual(round(0).map((c) => c!.type), ['start']);
  queue.caller('No problem.', s(13.5));
  assert.equal(queue.them(' you', s(14)), null);
  queue.caller('Yep. Yeah. [lip smack] Waiting. Yeah. Yep. [lip smack] Just waiting. [lip smack] Still on the line. [lip smack] Yeah, still here. Patient here. [lip smack] Still holding. [lip smack] M-more than willing to wait.', s(15));
  assert.deepEqual(round(195), []);
  queue.caller('No problem', s(208.5));
  assert.equal(queue.them(' you', s(209)), null);
  queue.caller('. [lip smack] Just gonna keep hanging on here. [lip smack] Yeah, still here. Still here. [tongue click] Patient, waiting. Yeah.', s(210));
  assert.deepEqual(round(390), []);
  assert.ok(queue.holding(), 'still in the queue');
  // A clerk who picks up and is answered for real ends it, back-dated to when she spoke, "yep" or not.
  assert.equal(queue.them(' Okay, I have the case pulled up now.', s(500)), null);
  queue.caller('Yep, that is the one. Can you tell me when the hearing is?', s(501));
  assert.deepEqual(queue.them(' Sure', s(510)), { type: 'end', at: s(500), seconds: 500 });
});

test('a line that only rings or plays music after a key is a hold, from when the menu went quiet', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // call_ed97qwi09r6dx1wk (Nov 30): Bingo Wholesale's "to speak with our customer service, press
  // eight" put the call through on 8, the transfer rang with no words for 100s, and the 3-minute
  // limit hung up on it with no hold counted. The same at Breadberry (0, 250s) and Costco
  // Saint-Jérôme (1 then 5, 85s).
  const bingo = new HoldMeter();
  assert.equal(bingo.them('To speak with our customer service, press eight. To repeat this message, press nine', s(60)), null);
  // A few seconds of sound could still be the next prompt on its way.
  assert.equal(bingo.afterKey(s(74), s(80)), null);
  assert.deepEqual(bingo.afterKey(s(74), s(89)), { type: 'start', at: s(74) });
  assert.equal(bingo.afterKey(s(74), s(95)), null, 'one hold, not one per frame');
  assert.equal(bingo.wordlessFor(s(174)), 100_000);
  // The person who picks up ends it.
  assert.deepEqual(bingo.them('Customer service, this is Dana, how can I help you?', s(180)), { type: 'end', at: s(180), seconds: 106 });

  // The rest of the prompt the key cut into is still the menu: the wait starts once it stops.
  const trailing = new HoldMeter();
  assert.equal(trailing.them('For pharmacy, press 3.', s(10)), null);
  assert.equal(trailing.them(' To repeat this menu, press nine.', s(11)), null);
  assert.deepEqual(trailing.afterKey(s(10), s(27)), { type: 'start', at: s(11) });

  // Words after the key answered it: a submenu or a person, not a wait.
  const submenu = new HoldMeter();
  assert.equal(submenu.them('For billing, press 2.', s(0)), null);
  assert.equal(submenu.them(' Billing. For a payment, press 1. For a balance, press 2.', s(8)), null);
  assert.equal(submenu.afterKey(s(4), s(40)), null);

  // A key that rang through to another menu was the menu loading, not a hold: it ends there.
  const loading = new HoldMeter();
  assert.equal(loading.them('For the pharmacy, press 3.', s(0)), null);
  assert.equal(loading.afterKey(s(2), s(20))?.type, 'start');
  assert.deepEqual(loading.them('Thank you for calling the pharmacy. For refills, press 1. For a pharmacist, press 2.', s(24)), { type: 'end', at: s(24), seconds: 22 });

  // A queue recording after the ringing confirms the hold: the wait runs on, and it is no longer
  // just ringing.
  const queue = new HoldMeter();
  assert.equal(queue.them('For an agent, press 0.', s(0)), null);
  assert.equal(queue.afterKey(s(3), s(20))?.type, 'start');
  assert.equal(queue.them('All of our agents are currently assisting other callers. Please stay on the line.', s(40)), null);
  assert.ok(queue.holding());
  assert.equal(queue.them(' For a callback instead, press 1.', s(60)), null);
  assert.ok(queue.holding());
  assert.equal(queue.wordlessFor(s(900)), 0);

  // Anyone saying anything since the ringing began means someone is there.
  const hello = new HoldMeter();
  assert.equal(hello.them('For the front desk, press 0.', s(0)), null);
  assert.equal(hello.afterKey(s(2), s(20))?.type, 'start');
  assert.equal(hello.them('Hello?', s(700)), null);
  assert.equal(hello.wordlessFor(s(900)), 0);

  // No key, or a hold already going: nothing to start.
  assert.equal(new HoldMeter().afterKey(0, s(30)), null);
  const held = new HoldMeter();
  assert.equal(held.them('Please hold.', s(0))?.type, 'start');
  assert.equal(held.afterKey(s(5), s(30)), null);
  assert.equal(held.wordlessFor(s(900)), 0);
});

test('a line that only plays music or rings from pickup, with nobody saying a word, is a hold from pickup', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // call_7ndix2v08odmh1g1 (Dec 6): Apple Omotesando answered with an automated greeting and then
  // only music. Nothing was said for 12 minutes, so no hold was counted: all 22 minutes were billed
  // at full price, and the call was hung up at its limit with $10 just added.
  const apple = new HoldMeter();
  assert.equal(apple.afterPickup(s(0), s(10)), null, 'a pickup may still find its words');
  assert.deepEqual(apple.afterPickup(s(0), s(15)), { type: 'start', at: s(0) });
  assert.equal(apple.afterPickup(s(0), s(20)), null, 'one hold, not one per frame');
  assert.equal(apple.wordlessFor(s(600)), 600_000, 'a line that has only made sound since counts toward a dead hold');
  // Lyrics are words nobody answers: still the queue, and no longer a line with nothing said.
  assert.equal(apple.them('Across a crowded room, you find someone', s(731)), null);
  assert.ok(apple.holding());
  assert.equal(apple.wordlessFor(s(900)), 0);
  // Anyone speaking since pickup: someone is there.
  const hello = new HoldMeter();
  assert.equal(hello.them('Hello?', s(1)), null);
  assert.equal(hello.afterPickup(s(0), s(30)), null);
});

test("a Greek queue is a hold, through the agent's own \"give me a minute\", until she is back", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Plaisio Computers, Dec 1 (call_aiqsp9r55q0utex6): two queues in Greek counted as no hold at all,
  // so seven minutes of them were billed at full price and the 10-minute limit hung up on the second
  // one instead of extending it. The lines as they came in.
  const plaisio = new HoldMeter();
  assert.equal(plaisio.them('Για νέα παραγγελία και πληροφορίες προϊόντων, πατήστε 1.', s(9)), null);
  assert.equal(plaisio.them('Καλώς ήρθατε στο Τμήμα Εξυπηρέτησης Πελατών', s(49)), null);
  plaisio.caller('Ευχαριστώ.', s(50));
  assert.equal(plaisio.them('. Παρακαλώ περιμένετε. Σας ενημερώνουμε πως ο μέγιστος χρόνος αναμονής είναι 3 λεπτά. Παρακαλώ περιμένετε', s(52))?.type, 'start');
  plaisio.caller('Καλημέρα.', s(53));
  assert.equal(plaisio.them('Καλημέρα σας, με Δήμητρα', s(340)), null);
  plaisio.caller('Α, καλημέρα σας, θέλω να ρωτήσω κάτι για το κατάστημά σας στη Μεσογείων.', s(341));
  const back = plaisio.them('Ναι', s(352));
  assert.deepEqual(back && { type: back.type, at: back.at }, { type: 'end', at: s(340) });
  assert.equal(plaisio.them('δώστε μου ένα λεπτό', s(368))?.type, 'start');
  plaisio.caller('Ναι βεβαίως.', s(368.5));
  assert.equal(plaisio.them('παρακαλώ να σας συνδέσω λιγάκι με πωλητή μια στιγμή', s(369)), null);
  plaisio.caller('Α, ναι, ναι, ευχαριστώ.', s(370));
  assert.equal(plaisio.them('Καλώς ήρθατε στο τμήμα εξυπηρέτησης plaisio τελεία gr. Παρακαλώ περιμένετε.', s(379)), null);
  assert.ok(plaisio.holding(), 'still waiting in the second queue at the time limit');

  // Other Greek lines from that account's calls: written without accents, a transfer, a busy agent's
  // "half a minute", and an agent back by name.
  assert.equal(new HoldMeter().them('Παρακαλω περιμενετε', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('Θα σας συνδέσω με έναν εκπρόσωπο μου για να σας βοηθήσει με την κάρτα σας.', s(0))?.type, 'start');
  assert.equal(new HoldMeter().them('Μισό λεπτό παρακαλώ', s(0))?.type, 'start');
  const named = new HoldMeter();
  named.them('Σας συνδέω.', s(0));
  assert.equal(named.them('Ονομάζομαι Χριστίνα, πώς θα μπορούσα να σας εξυπηρετήσω', s(90))?.type, 'end');
  // A greeting in the same breath as the wait is a person, not a queue.
  assert.equal(new HoldMeter().them('Παρακαλώ περιμένετε για να συνδεθείτε με εκπρόσωπό μας Eurobank παρακαλώ, πώς μπορώ να εξυπηρετήσω', s(0)), null);
  // Ordinary Greek talk is no wait.
  assert.equal(new HoldMeter().them('Τίποτα δε σκέφτομαι αυτή τη στιγμή.', s(0)), null);
  assert.equal(new HoldMeter().them('Το Starlink Mini Kit το έχουμε στο κατάστημα.', s(0)), null);
});

test('a Swedish queue is a hold, through its tips going round, until someone there answers our caller', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Nordic Wellness, Dec 10 (call_j63tfjz7lpihpew9): its queue in Swedish counted as no hold at all,
  // so 22 minutes of it were billed at full price, and the limit hung up on the call second in line.
  // The lines as they came in.
  const tip = 'Du vet väl om att vi har enklare frågor såsom exempelvis frågor kring medlemskap, kampanjer, rabatter, intyg, kan du ta kontakt med klubbarna direkt. Klubbarnas telefonnummer finner du enkelt på respektive klubbs hemsida. ';
  const q = new HoldMeter();
  assert.equal(q.them(tip, s(4)), null);
  assert.equal(q.them('Hej och välkommen till Nordic Wellness kundservice. Du är nu placerad i kö och vi tar emot ditt samtal så fort vi kan. ', s(30))?.type, 'start');
  assert.equal(q.them('Kom ihåg att vi även finns i chatten som du hittar på vår hemsida. Din plats i kön är 8. Beräknad väntetid är 9 minuter ', s(40)), null);
  for (const [at, place] of [[300, 5], [600, 4]] as const) {
    assert.equal(q.them(tip, s(at)), null);
    assert.equal(q.them(`Din plats i kön är ${place}. Beräknad väntetid är 16 minuter `, s(at + 20)), null);
  }
  assert.equal(q.them(tip, s(1100)), null);
  q.caller('Hej, jag är Sams AI-assistent och det här samtalet är inspelat. Är det okej?', s(1101));
  assert.equal(q.them('Din plats i kön är 2. Beräknad väntetid är 8 minuter', s(1168)), null);
  assert.ok(q.holding(), 'still second in line at the time limit');
  // The agent who picks up, answered, ends it where she spoke.
  assert.equal(q.them('Nordic Wellness kundservice, du pratar med Emma.', s(1400)), null);
  q.caller('Hej Emma, jag ringer för Sam om hans medlemskap.', s(1401));
  assert.deepEqual(q.them('Okej, vad gäller det?', s(1406)), { type: 'end', at: s(1400), seconds: 1370 });
  // Each of its waits on its own.
  for (const line of ['Du är nu placerad i kö.', 'Din plats i kön är 3.', 'Beräknad väntetid är 4 minuter.', 'Vi tar emot ditt samtal så fort vi kan.']) {
    assert.equal(new HoldMeter().them(line, s(0))?.type, 'start', line);
  }
  // Ordinary Swedish talk is no wait.
  assert.equal(new HoldMeter().them('Vi har öppet till klockan åtta i kväll.', s(0)), null);
  assert.equal(new HoldMeter().them('Ditt medlemskap går ut i januari.', s(0)), null);
});

test('a hold ended by someone greeting us says when, for the time limit; one our caller ended by answering does not', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  const q = new HoldMeter();
  assert.equal(q.them('Stay on the line for the next available consultant.', s(54))?.type, 'start');
  assert.equal(q.greetedAt(), null);
  assert.equal(q.them(' Thank you for calling Micro Center, my name is', s(70))?.type, 'end');
  assert.equal(q.greetedAt(), s(70));
  // The next hold starts afresh.
  assert.equal(q.them(' Let me check on that, one moment please.', s(90))?.type, 'start');
  assert.equal(q.greetedAt(), null);
  q.them(' Okay so we do have three of them', s(150));
  q.caller('Great, can you hold them for pickup today?', s(151));
  assert.equal(q.them(' Sure', s(160))?.type, 'end');
  assert.equal(q.greetedAt(), null, 'answered, not greeted');
});

test("our caller's turn is judged in a moment however many sounds piled up in it, and still read the same", async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Over a music hold the other side says nothing for minutes while GPT-Live's sounds ("[clears
  // throat]", "[hums]", "Mm.") pile up in our caller's turn, judged whole once they speak again. A
  // turn that wasn't only acknowledging took exponentially long to rule out: eight "[clears throat]"
  // and an "Mm." took 43s. The session ran over its CPU limit and was reset mid-hold, losing the call
  // each time: call_m6wmc7qnh26u51v7 and call_ohvdr5sboeplfb14 (Dec 4), call_65mo1h0sttv7n7nm (Dec 9).
  const judged = (turn: string, back: string) => {
    const q = new HoldMeter();
    assert.equal(q.them('All of our representatives are still assisting other customers.', s(0))?.type, 'start');
    q.caller(turn, s(1));
    const start = performance.now();
    const change = q.them(back, s(600));
    return { change, ms: performance.now() - start, holding: q.holding() };
  };
  for (const [turn, back] of [
    ['[clears throat] '.repeat(7) + 'Mm.', ' Thank you for holding.'],
    ['uckle] ' + '[hums] '.repeat(9) + 'Mm.', ' Thank you for holding.'],
    ['si, '.repeat(22) + 'quiero una cita', ' Gracias por esperar.'],
    ['μ'.repeat(38) + ' θέλω', ' Παρακαλώ περιμένετε.'],
  ]) {
    const { ms } = judged(turn, back);
    assert.ok(ms < 50, `${turn.slice(0, 30)}… took ${Math.round(ms)}ms`);
  }
  // Sounds alone, a sound cut in two by the turn, and repeated "sì" or "μμμ" are still no answer.
  for (const turn of ['[clears throat] '.repeat(40) + 'Mm.', 'uckle] [hums]', '[clears', 'Sì, sì, sì, va bene.', 'Sí, sí. Si, gracias.', 'Μμμμμμ, ναι.']) {
    assert.equal(judged(turn, ' Thank you for holding.').holding, true, `"${turn.slice(0, 30)}" ended the hold`);
  }
  // A person back, answered for real after the sounds, still ends it, back-dated to when they spoke.
  const back = new HoldMeter();
  back.them('All of our representatives are still assisting other customers.', s(0));
  back.caller('[clears throat] '.repeat(12), s(1));
  back.them(' Hi, this is Dana. Can I get the order number?', s(600));
  back.caller('Sure, it is four four one seven.', s(601));
  assert.deepEqual(back.them(' Okay', s(610)), { type: 'end', at: s(600), seconds: 600 });
});

test('a hold says whether a person asked us to wait, or it is a transfer or a queue: the latest words asking decide', async () => {
  const { HoldMeter } = await import('../src/server/voice/hold');
  // Five Below (call_x25yrdf0y2pfa497): someone gone to look, who comes back to a silent line.
  for (const words of ['Okay, let me go look, hold on one second.', 'Please hold while I check with my manager.', 'Give me just a minute to pull that up.', 'One moment please.', 'Sorry for the wait, let me check one more thing.']) {
    const hold = new HoldMeter();
    assert.equal(hold.them(words, s(10))?.type, 'start', words);
    assert.equal(hold.byPerson(), true, words);
  }
  // Nobody we spoke with is coming back to these: a transfer, or a queue.
  for (const words of ['Please hold while I transfer you.', "I'm going to connect you with our billing department.", 'All of our representatives are currently assisting other callers.', 'Your call is important to us.', 'Thank you for calling. We will be with you shortly.', 'The estimated wait time is 4 minutes.', 'Por favor espere mientras le estamos transfiriendo.', 'Du är nu placerad i kö.']) {
    const hold = new HoldMeter();
    assert.equal(hold.them(words, s(10))?.type, 'start', words);
    assert.equal(hold.byPerson(), false, words);
  }
  // A line ringing or playing after a key or pickup, with nothing said.
  const rang = new HoldMeter();
  assert.equal(rang.them('For an agent, press 0.', s(0)), null);
  assert.equal(rang.afterKey(s(3), s(20))?.type, 'start');
  assert.equal(rang.byPerson(), false);
  const music = new HoldMeter();
  assert.equal(music.afterPickup(s(0), s(15))?.type, 'start');
  assert.equal(music.byPerson(), false);
  // A queue's rep who picks up and goes to look is a person's hold; a person who transfers us is a transfer.
  const queue = new HoldMeter();
  assert.equal(queue.them('All of our agents are busy.', s(0))?.type, 'start');
  assert.equal(queue.them(' Let me check on that for you, one moment.', s(300)), null);
  assert.ok(queue.holding());
  assert.equal(queue.byPerson(), true);
  assert.equal(queue.them(" I'm going to transfer you to claims.", s(400)), null);
  assert.equal(queue.byPerson(), false);
  // A hold resumed after a session reset doesn't know who asked: it is waited on as a person's.
  assert.equal(new HoldMeter(s(0)).byPerson(), true);
  assert.equal(new HoldMeter().byPerson(), false, 'no hold');
});
