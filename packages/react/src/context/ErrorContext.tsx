import { createContext, useContext } from 'react';
import { IWithChildren } from '../commonModels';

export interface IWithError {
  readonly error: Error;
}

const ErrorContext = createContext<Error>(undefined!);

export function ProvideError({
  error,
  children,
}: IWithChildren & IWithError) {
  return (
    <ErrorContext.Provider value={error}>
      {children}
    </ErrorContext.Provider>
  );
}

export function useError() {
  return useContext(ErrorContext);
}
