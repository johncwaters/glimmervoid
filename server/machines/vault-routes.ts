import type { Express } from 'express';

import { MACHINE_VAULT_ANSWER_ROUTE, MACHINE_VAULT_CARD_ROUTE, VaultAnswer, VaultCardNotice } from '../../shared/contracts/machines.ts';
import type { MachineChildReply } from '../../shared/contracts/machines.ts';
import type { HomeVault } from '../secrets/home-vault.ts';
import { NOT_A_LINKED_HOME } from './linked-home-requests.ts';
import type { AnswerHome } from './linked-home-requests.ts';

interface VaultRoutesOptions {
  homeVault: () => Pick<HomeVault, 'takeAnswer' | 'noteCard'> | null;
  answerHome: AnswerHome;
}

const TAKEN: { status: number; body: MachineChildReply } = { status: 200, body: { ok: true } };

function mountVaultRoutes(app: Express, { homeVault, answerHome }: VaultRoutesOptions): void {
  app.post(MACHINE_VAULT_ANSWER_ROUTE, (request, response, next) => {
    answerHome(request, response, VaultAnswer, (home, answer) => {
      const vault = homeVault();
      if (vault === null) return NOT_A_LINKED_HOME;
      vault.takeAnswer(home, answer);
      return TAKEN;
    }).catch(next);
  });
  app.post(MACHINE_VAULT_CARD_ROUTE, (request, response, next) => {
    answerHome(request, response, VaultCardNotice, (home, notice) => {
      const vault = homeVault();
      if (vault === null) return NOT_A_LINKED_HOME;
      vault.noteCard(home, notice);
      return TAKEN;
    }).catch(next);
  });
}

export { mountVaultRoutes };
