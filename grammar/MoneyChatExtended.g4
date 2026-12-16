// Complete Upgraded Pocket Ledger DSL Grammar Specification (ANTLR4)
// Mirrors web/dsl/lexer.js + web/dsl/parser.js 1-to-1 and supersedes the
// 4-query baseline in MoneyChatLexer.g4 / MoneyChatParser.g4 while remaining
// 100% backwards-compatible with all legacy read-only English questions.

grammar MoneyChatExtended;

command
  : ( addIncome
    | addExpense
    | totalQuery
    | compareQuery
    | maxQuery
    | createGoal
    | contributeGoal
    | listGoals
    | deleteGoal
    | feasibilityQuery
    | alertQuery
    | setAlertThreshold
    | helpQuery
    ) (QUESTION | DOT)? EOF
  ;

// Data entry (triggers Feature 6 automatically on expenses)
addIncome
  : 'income' amount ('on' | 'for' | 'in' | 'from')? INCOME_CAT STRING? ('on'? dateAtom)?
  ;

addExpense
  : 'expense' amount ('on' | 'for' | 'in' | 'from')? EXPENSE_CAT STRING? ('on'? dateAtom)?
  ;

// Feature 1: Total income, expense, or cashflow (including custom date ranges)
totalQuery
  : 'total' ('income' | 'expense' | 'cashflow')? (('on' | 'for' | 'in')? (INCOME_CAT | EXPENSE_CAT))? period?
  ;

// Feature 2: Compare any two periods (year, month, day, or custom date range)
compareQuery
  : 'compare' 'my'? ('income' | 'expense' | 'cashflow')? period ('vs' '.'? | 'versus' | 'and' | 'to' | 'with' | 'compared' ('to' | 'with')) period
  ;

// Feature 3: Highest income or expense (defaults to last 5 years; preserves ties)
maxQuery
  : ('max' | 'highest' | 'largest' | 'biggest') 'my'? ('income' | 'expense') ('all' | ('in' | 'on' | 'for')? (INCOME_CAT | EXPENSE_CAT))? period?
  ;

// Feature 4: Savings goals & daily required savings lifecycle
createGoal
  : 'goal' goalName ('target' | 'of' | 'for')? amount (('by' | 'before' | 'until' | 'on') dateAtom | ('in' | 'within' | 'for') INT DURATION_UNIT)
  ;

contributeGoal
  : 'contribute' 'to'? 'goal'? goalName amount
  | ('contribute' | 'save') amount ('to' | 'for' | 'toward' | 'towards' | 'into')? 'goal'? goalName
  ;

listGoals : 'goals' ;
deleteGoal : 'delete' 'goal' goalName ;

// Feature 5: Spending feasibility rule engine
feasibilityQuery : 'feasible' ('to' | 'spend' | 'buy' | 'for')? amount (('on' | 'for')? (STRING | WORD))? ;

// Feature 6: Overspending alerts & persistent threshold
alertQuery : 'alert' period? ;
setAlertThreshold : 'set' 'alert' ('to' | 'at')? (PERCENT | INT) ;
helpQuery : 'help' | 'commands' ;

goalName : STRING | WORD+ ;
amount : MONEY | INT ;

period
  : ('on' | 'in' | 'for' | 'during' | 'of')?
    ( 'from' dateAtom ('to' | 'through' | 'until') dateAtom
    | 'month' (SLASH_MONTH | ISO_MONTH | namedDate)
    | 'year' INT
    | 'day' dateAtom
    | ISO_DATE | ISO_MONTH | SLASH_MONTH | INT | namedDate | relative
    )
  ;

dateAtom : ISO_DATE | 'today' | 'yesterday' | namedDate ;
namedDate : MONTH (ORDINAL_DAY COMMA? INT? | INT (COMMA? INT)?)? | (ORDINAL_DAY | INT) MONTH INT? ;
relative : 'today' | 'yesterday' | ('this' | 'last') ('month' | 'year') | 'all' 'time' ;

INCOME_CAT : 'salary' | 'paycheck' | 'wages' | 'payroll' | 'freelance' | 'bonus' | 'side' | 'contract' | 'investment' | 'interest' | 'dividend' | 'other_income' | 'gift' | 'refund' | 'other' ;
EXPENSE_CAT : 'housing' | 'rent' | 'food' | 'groceries' | 'dining' | 'coffee' | 'restaurant' | 'transport' | 'transportation' | 'commute' | 'gas' | 'fuel' | 'transit' | 'shopping' | 'clothes' | 'electronics' | 'bills' | 'utilities' | 'electricity' | 'water' | 'internet' | 'phone' | 'entertainment' | 'movies' | 'games' | 'subscriptions' | 'travel' | 'education' | 'health' | 'healthcare' | 'medical' | 'pharmacy' | 'gym' | 'other' ;
DURATION_UNIT : 'day' 's'? | 'week' 's'? | 'month' 's'? | 'year' 's'? ;
MONTH : 'jan' 'uary'? | 'feb' 'ruary'? | 'mar' 'ch'? | 'apr' 'il'? | 'may' | 'jun' 'e'? | 'jul' 'y'? | 'aug' 'ust'? | 'sep' 't'? 'ember'? | 'oct' 'ober'? | 'nov' 'ember'? | 'dec' 'ember'? ;

ISO_DATE : [0-9][0-9][0-9][0-9] '-' [0-9][0-9]? '-' [0-9][0-9]? ;
ISO_MONTH : [0-9][0-9][0-9][0-9] '-' [0-9][0-9]? ;
SLASH_MONTH : [0-9][0-9]? '/' [0-9][0-9][0-9][0-9] ;
PERCENT : [0-9]+ ('.' [0-9]+)? '%' ;
MONEY : '$'? [0-9]+ (',' [0-9][0-9][0-9])* ('.' [0-9]+)? [kKmM]? ;
ORDINAL_DAY : [0-9][0-9]? ('st' | 'nd' | 'rd' | 'th') ;
INT : [0-9]+ ;
STRING : '"' (~["\\] | '\\' .)* '"' ;
WORD : [a-zA-Z_]+ ;
QUESTION : '?' ;
DOT : '.' ;
COMMA : ',' ;
WS : [ \t\r\n]+ -> skip ;
