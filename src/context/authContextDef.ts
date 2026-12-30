import { createContext } from 'react';
import { Session } from '@supabase/supabase-js';
import { UserProfile } from '@/domain/types';

export interface AuthContextType {
  user: UserProfile | null;
  session: Session | null;
  isLoading: boolean;
  error: string | null;
  login: (email: string, password: string) => Promise<{ success: boolean; error?: string }>;
  logout: () => Promise<void>;
  clearError: () => void;
  refreshUser: () => Promise<void>;
  /** The password was right; the server still wants the code from the authenticator app. */
  secondStepRequired?: boolean;
  /** After a good code: asks the server again and lets the person in. */
  finishSecondStep?: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);
