import { createContext, useContext } from 'react';

export const AuthContext = createContext(null);
export const GoogleContext = createContext(null);
export const DraftsContext = createContext(null);

export const useAuth = () => useContext(AuthContext);
export const useGoogle = () => useContext(GoogleContext);
export const useDrafts = () => useContext(DraftsContext);
