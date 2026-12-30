import { useState } from 'react';
import { TextField } from './forms.jsx';
import { CATALOGUE_CHECKED, searchCatalogue } from '../../../shared/catalogue.js';
import { formatDate } from '../../../shared/dates.js';
import { formatRate } from '../../../shared/money.js';

/** Look up an HSN or SAC code by what is sold. It fills in a suggestion; the owner decides. */
export function CatalogueSearch({ onChoose }) {
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState(null);
  const results = chosen ? [] : searchCatalogue(text);
  const choose = (entry) => {
    setChosen(entry);
    onChoose(entry);
  };
  let status = '';
  if (chosen) status = chosen.code ? `Code ${chosen.code} filled in. ${chosen.detail}` : `Enter your full code. It starts with ${chosen.codes.join(' or ')}. ${chosen.detail}`;
  else if (text.trim().length > 1) status = results.length ? '' : 'Nothing found in this short list. Look the code up on the GST portal or ask your accountant.';

  return (
    <div className="span-2 catalogue">
      <TextField
        label="Find a code"
        optional
        type="search"
        placeholder="For example website, salon, notebook or 9987"
        value={text}
        onChange={(value) => {
          setText(value);
          setChosen(null);
        }}
        hint={`A short list of common goods and services, compared with the official notifications on ${formatDate(CATALOGUE_CHECKED)}. It is a guide and no guarantee.`}
        autoComplete="off"
        // Enter looks up here. It must not save the half-filled form around it.
        onKeyDown={(event) => event.key === 'Enter' && event.preventDefault()}
      />
      {results.length > 0 && (
        <ul className="catalogue-results" aria-label="Codes found">
          {results.map((entry) => (
            <li key={entry.id}>
              <button type="button" onClick={() => choose(entry)}>
                <strong>{entry.code || entry.codes.join(', ')}</strong>
                <span>
                  {entry.name}
                  {entry.detail !== entry.name && <small>{entry.detail.replace(`${entry.name}. `, '')}</small>}
                </span>
                <em>{entry.rateBp === null ? 'Ask your CA' : formatRate(entry.rateBp)}</em>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="field-hint" role="status">
        {status}
      </p>
    </div>
  );
}
